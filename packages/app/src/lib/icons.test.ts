import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { ICONS } from "./icons"

/** Every `lucide:<Name>` the code stores or falls back to must be in the registry —
 *  `ConceptIcon` renders an unknown name as NOTHING, so a miss is a silently blank
 *  icon (the sidebar's dashboard fallback was one). */
const ROOTS = ["src", "server", "engine", "scripts"]
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f)
    if (f === "node_modules") return []
    if (statSync(p).isDirectory()) return files(p)
    return /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) ? [p] : []
  })

describe("icon registry", () => {
  it("knows every lucide icon referenced in code", () => {
    const missing = new Set<string>()
    for (const file of ROOTS.flatMap((r) => files(path.resolve(__dirname, "../..", r)))) {
      // Code only: doc comments say `lucide:Name` as a placeholder.
      const code = readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
        .join("\n")
      for (const [, name] of code.matchAll(/["']lucide:([A-Za-z0-9]+)["']/g)) {
        if (!(name! in ICONS)) missing.add(`${name} (${path.basename(file)})`)
      }
    }
    expect([...missing]).toEqual([])
  })
})
