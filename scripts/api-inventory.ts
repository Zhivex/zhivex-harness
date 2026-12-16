import assert from "node:assert/strict";
import path from "node:path";
import ts from "typescript-compiler-api";
import manifest from "../package.json";
import engine from "../contracts/engine-api.json";
import root from "../contracts/public-api.json";
import signatures from "../contracts/stable-api-signatures.json";

const output = "contracts/api-inventory.json";
const app = process.argv[2];
const consumers = new Map<string, Set<string>>();
async function scan(directory: string, consumer: string) {
  for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: directory })) {
    const source = await Bun.file(path.join(directory, file)).text();
    if (!source.includes(manifest.name)) continue;
    const record = (specifier: string, name = "*") => {
      if (specifier !== manifest.name && !specifier.startsWith(manifest.name + "/")) return;
      const key = "." + specifier.slice(manifest.name.length) + "#" + name;
      if (!consumers.has(key)) consumers.set(key, new Set());
      consumers.get(key)!.add(consumer);
    };
    const visit = (node: ts.Node): void => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
        if (bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) {
          for (const item of bindings.elements) record(node.moduleSpecifier.text, (item.propertyName ?? item.name).text);
        } else record(node.moduleSpecifier.text);
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
        record(node.arguments[0].text);
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        record(node.argument.literal.text, node.qualifier?.getText());
      }
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  }
}
await scan("packages/cli/src", "CLI");
if (app) await scan(path.join(app, "packages/desktop/src"), "Desktop");

const sources = Object.entries(manifest.exports).map(([entry, value]) => ({
  entry, file: value.types.replace("./dist/", "packages/core/src/").replace(/\.d\.ts$/, ".ts")
}));
const program = ts.createProgram(sources.map(s => s.file), {
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ES2022, resolveJsonModule: true, skipLibCheck: true
});
const checker = program.getTypeChecker();
const lines: string[] = [];
for (const { entry, file } of sources) {
  const contract = engine.entrypoints[entry as keyof typeof engine.entrypoints];
  if (contract) assert.equal(file, "packages/core/" + contract.source);
  else assert(entry === "." || entry === "./cli");
  const symbol = checker.getSymbolAtLocation(program.getSourceFile(file)!)!;
  const exports = checker.getExportsOfModule(symbol).sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  if (contract) assert.deepEqual(exports.map(s => s.name), [...new Set(contract.exports.map(e => e.name))].sort(), entry);
  if (entry === ".") assert.deepEqual(exports.map(s => s.name), [...new Set([...root.runtimeExports, ...root.typeExports])].sort());
  for (const item of exports) {
    const name = item.name;
    const resolved = item.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(item) : item;
    const owner = path.relative(process.cwd(), resolved.declarations![0]!.getSourceFile().fileName).split(path.sep).join("/").replace(/^.*node_modules\//, "");
    const declared = contract?.exports.find(e => e.name === name);
    const runtime = declared ? declared.kind === "runtime" : entry === "." ? root.runtimeExports.includes(name) : Boolean(resolved.flags & ts.SymbolFlags.Value);
    const kind = runtime ? "runtime" : "type";
    const suffix = runtime ? "RuntimeExports" : "TypeExports";
    const tier = declared?.tier ?? (["stable", "beta", "experimental"] as const).find(t => root[`${t}${suffix}`].includes(name)) ?? "unclassified";
    const hash = signatures[`stable${suffix}`].find(s => s.name === name)?.sha256;
    const users = [...new Set([...(consumers.get(entry + "#" + name) ?? []), ...(consumers.get(entry + "#*") ?? [])])];
    lines.push(JSON.stringify({entry, name, kind, owner, environment: contract?.environment ?? "node", tier, rootSignature: hash ?? null, consumers: users}));
  }
}
const data = "[\n  " + lines.join(",\n  ") + "\n]\n";
if (process.argv.includes("--write")) {
  assert(app && app !== "--write", "Pass zhivex-app before --write");
  await Bun.write(output, data);
} else {
  const previous = await Bun.file(output).json();
  if (!app) for (const row of previous) row.consumers = row.consumers.filter((name: string) => name !== "Desktop");
  assert.deepEqual(JSON.parse(data), previous, "Regenerate inventory with bun run api:inventory ../zhivex-app --write");
}
console.log(sources.length, "entrypoints,", lines.length, "symbol bindings");
