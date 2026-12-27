// Northstar Premium Ballast — offline sandbox entrypoint.
// The grader runs this with no network and no secrets. Its only job is to
// copy the committed bind receipt (PREDICTED.json) into the output folder,
// byte for byte, so the house scorer can read the signed window snapshot
// for asset_class "option" from predicted.gg itself.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// Candidate homes for the receipt, most specific first: an explicit bot dir
// from the harness, the conventional /bot mount, this file's own folder,
// then the current working directory (local grader-simulation runs).
const candidates: string[] = [];
if (process.env.MAKEFUN_BOT_DIR) {
  candidates.push(join(process.env.MAKEFUN_BOT_DIR, "PREDICTED.json"));
}
candidates.push("/bot/PREDICTED.json", join(here, "PREDICTED.json"));
candidates.push(join(process.cwd(), "PREDICTED.json"));

// De-duplicate while preserving order (here and cwd often coincide).
const unique = [...new Set(candidates)];
const source = unique.find((p) => existsSync(p));
if (!source) {
  console.error("PREDICTED.json not found in any known location");
  process.exit(1);
}

const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
mkdirSync(outDir, { recursive: true });
copyFileSync(source, join(outDir, "PREDICTED.json"));
console.log(`copied ${source} -> ${join(outDir, "PREDICTED.json")}`);
