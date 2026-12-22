import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runAsEntryPoint } from "../../test-support/entry-point.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("entry point", () => {
  it.each(["index.js", "dist/index.js"])(
    "%s runs under NODE_ENV=test and fails on missing input",
    (file) => {
      const { status, output } = runAsEntryPoint(join(here, file));

      expect({ status, output }).toMatchObject({
        status: 1,
        output: expect.stringContaining("::error::Axe accessibility check action failed: Needs either RESULTS_PATH"),
      });
    },
  );
});
