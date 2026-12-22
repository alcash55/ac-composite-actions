import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAsEntryPoint } from "../test-support/entry-point.js";

vi.mock("@actions/core", () => ({
  info: vi.fn(),
  notice: vi.fn(),
  warning: vi.fn(),
  setOutput: vi.fn(),
  setFailed: vi.fn(),
}));

const core = await import("@actions/core");
const { run } = await import("./index.js");

const here = dirname(fileURLToPath(import.meta.url));
const apiData = JSON.parse(
  readFileSync(join(here, "fixtures/apilayer-fullstack.json"), "utf8"),
);
const pdfText = readFileSync(join(here, "fixtures/resume-text.txt"), "utf8");

// run() reads the file from disk, but the stubbed extractor never parses it.
const resume = join(mkdtempSync(join(tmpdir(), "ats-run-")), "fullstack.pdf");
writeFileSync(resume, "%PDF-1.7 stub");

const env = { RESUME: resume, RESUME_PARSER_API_KEY: "test-key" };
const okFetch = async () => ({ ok: true, json: async () => apiData });
const outputs = () => Object.fromEntries(core.setOutput.mock.calls);

beforeEach(() => vi.clearAllMocks());

describe("run", () => {
  it("scores the resume and sets every output", async () => {
    await run(env, { fetchImpl: okFetch, extractText: async () => pdfText });

    expect(core.setFailed).not.toHaveBeenCalled();
    expect(outputs()).toMatchObject({
      ATS_PASSED: "true",
      ATS_RESUME: "fullstack.pdf",
      ATS_COMMENT_KEY: "fullstack",
    });
    expect(Number(outputs().ATS_SCORE)).toBeGreaterThanOrEqual(70);
  });

  // It used to warn and score from the API alone, which gave a different
  // number on the same resume with nothing but a warning to explain it.
  it("fails when the PDF text cannot be read, before calling the API", async () => {
    const fetchImpl = vi.fn(okFetch);
    await run(env, {
      fetchImpl,
      extractText: async () => {
        throw new Error("Invalid PDF structure");
      },
    });

    expect(core.setFailed).toHaveBeenCalledWith(
      "ATS Check action failed: Could not read text from the PDF: Invalid PDF structure",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(core.setOutput).not.toHaveBeenCalled();
  });

  it("fails with the status and body on an API error", async () => {
    await run(env, {
      fetchImpl: async () => ({ ok: false, status: 429, text: async () => "quota" }),
      extractText: async () => pdfText,
    });

    expect(core.setFailed).toHaveBeenCalledWith(
      "ATS Check action failed: Resume Parser API error (429): quota",
    );
    expect(core.setOutput).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...env, RESUME: join(tmpdir(), "missing.pdf") }, /Resume file not found/],
    [{ ...env, RESUME_PARSER_API_KEY: "" }, /RESUME_PARSER_API_KEY is not set/],
    [{ ...env, ATS_THRESHOLD: "high" }, /ATS_THRESHOLD must be an integer/],
  ])("fails once on bad input %#", async (badEnv, message) => {
    await run(badEnv, { fetchImpl: okFetch, extractText: async () => pdfText });

    expect(core.setFailed).toHaveBeenCalledTimes(1);
    expect(core.setFailed.mock.calls[0][0]).toMatch(message);
  });
});

describe("entry point", () => {
  it.each(["index.js", "dist/index.js"])(
    "%s runs under NODE_ENV=test and fails on missing input",
    (file) => {
      const { status, output } = runAsEntryPoint(join(here, file));

      expect({ status, output }).toMatchObject({
        status: 1,
        output: expect.stringContaining("::error::ATS Check action failed: Resume file not found"),
      });
    },
  );
});
