import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { z } from "zod";

const ROOT = join(import.meta.dirname, "..", "..");

function readJson<T>(path: string, schema: z.ZodType<T>): T {
  const parsed: unknown = JSON.parse(readFileSync(join(ROOT, path), "utf-8"));
  return schema.parse(parsed);
}

const manifest = readJson(
  "package.json",
  z.object({ name: z.string(), files: z.array(z.string()) }),
);

void describe("launch configs shipped by this repository", () => {
  void it("start the MCP server from the published package", () => {
    const { mcpServers } = readJson(
      ".mcp.json",
      z.object({
        mcpServers: z.record(
          z.string(),
          z.object({ command: z.literal("npx"), args: z.array(z.string()) }),
        ),
      }),
    );
    for (const { args } of Object.values(mcpServers)) {
      assert.equal(
        args.find((arg) => !arg.startsWith("-")),
        manifest.name,
      );
    }
  });

  void it("name the published package in the marketplace and registry entries", () => {
    const marketplace = readJson(
      ".claude-plugin/marketplace.json",
      z.object({
        plugins: z.array(
          z.object({ source: z.object({ package: z.string() }) }),
        ),
      }),
    );
    const registry = readJson(
      "server.json",
      z.object({ packages: z.array(z.object({ identifier: z.string() })) }),
    );
    for (const name of [
      ...marketplace.plugins.map((plugin) => plugin.source.package),
      ...registry.packages.map((entry) => entry.identifier),
    ]) {
      assert.equal(name, manifest.name);
    }
  });

  void it("publish the files an installed plugin reads", () => {
    for (const file of [".claude-plugin", ".mcp.json"]) {
      assert.ok(manifest.files.includes(file), `${file} is not published`);
    }
  });
});
