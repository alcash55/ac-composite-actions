import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runAsEntryPoint } from "../test-support/entry-point.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("entry point", () => {
  it.each(["index.js", "dist/index.js"])(
    "%s runs under NODE_ENV=test and fails on bad input",
    (file) => {
      const { status, output } = runAsEntryPoint(join(here, file), { SPELL_MESSAGE: "nope" });

      expect({ status, output }).toMatchObject({
        status: 1,
        output: expect.stringContaining("SPELL_MESSAGE is not valid JSON"),
      });
    },
  );
});
