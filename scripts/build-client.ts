import { build } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";

const outputs = [
  { entry: "client/app.ts", name: "APP_JS" },
  { entry: "client/sw.ts", name: "SW_JS" },
];
const generatedPath = "src/client-bundle.ts";

async function generate(): Promise<string> {
  const bundles = await Promise.all(
    outputs.map(async ({ entry }) => {
      const result = await build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        format: "iife",
        target: ["es2022"],
        minify: true,
      });
      return result.outputFiles[0]?.text ?? "";
    }),
  );
  return outputs
    .map(({ name }, index) => `export const ${name} = ${JSON.stringify(bundles[index])};`)
    .join("\n") + "\n";
}

const generated = await generate();
if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = await readFile(generatedPath, "utf8");
  } catch {
    current = "";
  }
  if (current !== generated) {
    console.error("src/client-bundle.ts is stale; run pnpm gen");
    process.exitCode = 1;
  }
} else {
  await writeFile(generatedPath, generated);
}
