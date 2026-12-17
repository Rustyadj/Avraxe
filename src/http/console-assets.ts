import { readdir, readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The console's static files. Only files found under public/ at first use are
 * served (an allowlist, so no request path is ever joined onto the
 * filesystem), plus the client-safe shared modules from src/lib, type-stripped,
 * so the browser runs the very timeline model the server type-checks.
 */

const PUBLIC_DIR = fileURLToPath(new URL("../../public/", import.meta.url));
const SHARED_DIR = fileURLToPath(new URL("../lib/", import.meta.url));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

/** Pure modules with no server imports. Their type-only imports vanish when stripped. */
const SHARED_MODULES = new Set(["graph/timeline-model.ts", "graph/semantics.ts"]);

export interface ConsoleAsset {
  body: string | Buffer;
  type: string;
}

async function scan(dir: string, files: Map<string, string>): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await scan(path, files);
    else if (entry.isFile() && TYPES[extname(entry.name)]) files.set("/" + relative(PUBLIC_DIR, path).split(sep).join("/"), path);
  }
}

export function consoleAssets(): (pathname: string) => Promise<ConsoleAsset | null> {
  let index: Promise<Map<string, string>> | null = null;
  return async (pathname) => {
    if (pathname.startsWith("/lib/")) {
      const module = pathname.slice("/lib/".length);
      if (!SHARED_MODULES.has(module)) return null;
      return { body: stripTypeScriptTypes(await readFile(join(SHARED_DIR, module), "utf8")), type: TYPES[".js"]! };
    }
    index ??= (async () => {
      const files = new Map<string, string>();
      await scan(PUBLIC_DIR, files);
      return files;
    })().catch((error: unknown) => {
      index = null;
      throw error;
    });
    const file = (await index).get(pathname === "/" ? "/index.html" : pathname);
    return file ? { body: await readFile(file), type: TYPES[extname(file)]! } : null;
  };
}
