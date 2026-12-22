import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { parse } from "yaml";
import {
  actionSourceFiles,
  declaredOutputNames,
  outputContractProblems,
  scanSetOutputCalls,
} from "../test-support/output-contract.js";

// The house standard (see markdown-checks/spellcheck/index.test.js): the
// outputs action.yml declares and the outputs the code sets must match in
// both directions. A declared output nobody sets stays empty forever. A set
// output nobody declares is a value callers cannot read.
describe("action.yml <-> index.js output contract", () => {
  it("declares every output the code sets, and sets every output action.yml declares", () => {
    const doc = parse(readFileSync(new URL("./action.yml", import.meta.url), "utf-8"));

    expect(declaredOutputNames(doc)).not.toHaveLength(0);

    const scan = scanSetOutputCalls(actionSourceFiles(fileURLToPath(new URL(".", import.meta.url))));

    expect(
      outputContractProblems({
        action: "ats-check",
        doc,
        scan,
        internalOutputs: {
          // The action's own pr-comment step reads it as COMMENT_KEY. It
          // names the marker per resume, and callers have no use for it.
          ATS_COMMENT_KEY: "read by the pr-comment step",
        },
      }),
    ).toEqual([]);
  });
});
