import * as vitest from "vitest";
import { conformanceSuite } from "../src/conformance/index.js";
import { MemoryStore } from "../src/index.js";

conformanceSuite({ name: "MemoryStore", factory: () => new MemoryStore(), runner: vitest });
