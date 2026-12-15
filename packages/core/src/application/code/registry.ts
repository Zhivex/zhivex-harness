import type { DatabaseSync } from "node:sqlite";
import type { ModelConnection } from "../services.js";
import { createCodeProjects } from "./projects.js";

export function openProjectRegistry(directory: string, database: DatabaseSync, connection: (id: string) => ModelConnection | undefined) {
  database.exec("CREATE TABLE IF NOT EXISTS code_projects(id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)");
  return createCodeProjects({
    directory,
    read() {
      const row = database.prepare("SELECT value FROM code_projects WHERE id=1").get() as { value: string } | undefined;
      return row ? JSON.parse(row.value) : undefined;
    },
    save(value) {
      database.prepare("INSERT OR REPLACE INTO code_projects VALUES(1,?)").run(JSON.stringify(value));
    },
    connection(id) {
      const resolved = connection(id);
      if (!resolved) throw new Error("CODE_CONNECTION_NOT_FOUND");
      const { sensitiveValues, ...model } = resolved;
      return {
        engine: {
          ...model, storeBackend: "sqlite", subagentProfiles: [], executionBackend: "none",
          toolPolicy: { schemaVersion: 1, explicitReview: { schemaVersion: 1 }, rules: [] }
        },
        sensitiveValues
      };
    }
  });
}
