/**
 * Tree-sitter (WASM) scanner — real AST import/symbol extraction.
 *
 * Uses web-tree-sitter + prebuilt grammar wasms (tree-sitter-wasms).
 * Produces the SAME output schema as regex-scanner.js so callers
 * (deterministic.js, surface.js) are engine-agnostic:
 *   extractImports(path, content, fileSet) -> { internal: [{from,to,kind}], external: [{from,package,kind}] }
 *   extractSymbols(path, content)          -> string[]
 *   extractRoutes(content)                 -> string[]
 *
 * Falls back per-file (not per-process) if a grammar can't be loaded.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

let ParserMod = null;
let initPromise = null;
const languageCache = new Map(); // langKey -> Language | null
let parser = null;

const GRAMMAR_DIR = process.env.GITDIAGRAM_SERVE_TS_GRAMMAR_DIR
  || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'node_modules', 'tree-sitter-wasms', 'out');

/** Map a file extension to a grammar wasm basename + lang key. */
const EXT_TO_GRAMMAR = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.tsx': 'tsx',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.c': 'c', '.h': 'c',
  '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp',
  '.cs': 'c_sharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.swift': 'swift',
  '.kt': 'kotlin', '.kts': 'kotlin',
  '.scala': 'scala',
  '.sh': 'bash', '.bash': 'bash',
  '.lua': 'lua',
  '.dart': 'dart',
  '.ex': 'elixir', '.exs': 'elixir',
};

export function grammarForPath(p) {
  const ext = path.posix.extname(p).toLowerCase();
  const lang = EXT_TO_GRAMMAR[ext];
  if (!lang) return null;
  return { lang, wasm: path.join(GRAMMAR_DIR, `tree-sitter-${lang}.wasm`) };
}

async function ensureInit() {
  if (!initPromise) {
    initPromise = (async () => {
      ParserMod = await import('web-tree-sitter');
      await ParserMod.Parser.init();
      parser = new ParserMod.Parser();
    })();
  }
  return initPromise;
}

async function getLanguage(lang, wasmPath) {
  if (languageCache.has(lang)) return languageCache.get(lang);
  try {
    await ensureInit();
    const fs = await import('node:fs');
    if (!fs.existsSync(wasmPath)) throw new Error(`grammar wasm not found: ${wasmPath}`);
    const langObj = await ParserMod.Language.load(wasmPath);
    languageCache.set(lang, langObj);
    return langObj;
  } catch {
    languageCache.set(lang, null);
    return null;
  }
}

/** True if the TS scanner can handle this file. */
export async function canScan(p) {
  const g = grammarForPath(p);
  if (!g) return false;
  return (await getLanguage(g.lang, g.wasm)) !== null;
}

/** Extract a string literal's raw text from a tree-sitter node (strips quotes). */
function stringText(node) {
  if (!node) return null;
  let t = node.type;
  // unwrap: string -> string_fragment / interpreted_string_literal -> string_content / encapsed_string -> string_content
  while (t === 'string' || t === 'interpreted_string_literal' || t === 'encapsed_string' || t === 'raw_string_literal') {
    const inner = node.namedChild(0);
    if (!inner) break;
    if (inner.type === 'string_fragment' || inner.type === 'string_content') return inner.text;
    node = inner; t = inner.type;
  }
  if (t === 'string_fragment' || t === 'string_content') return node.text;
  return node.text.replace(/^['"`]|['"`]$/g, '');
}

/** Walk a tree collecting import specifier strings with their kind. */
function collectJsImports(root) {
  const out = [];
  const visit = (n) => {
    if (!n) return;
    const t = n.type;
    if (t === 'import_statement') {
      const src = n.childForFieldName('source');
      if (src) out.push({ spec: stringText(src), kind: 'import' });
    } else if (t === 'export_statement') {
      const src = n.childForFieldName('source');
      if (src) out.push({ spec: stringText(src), kind: 're-export' });
    } else if (t === 'call_expression') {
      const fn = n.childForFieldName('function');
      if (fn && fn.type === 'identifier' && fn.text === 'require') {
        const args = n.childForFieldName('arguments');
        const first = args?.namedChild(0);
        if (first) out.push({ spec: stringText(first), kind: 'require' });
      } else if (fn && fn.type === 'import') {
        const args = n.childForFieldName('arguments');
        const first = args?.namedChild(0);
        if (first) out.push({ spec: stringText(first), kind: 'dynamic-import' });
      }
    }
    for (let i = 0; i < n.childCount; i++) visit(n.child(i));
  };
  visit(root);
  return out;
}

function collectPythonImports(root) {
  const out = [];
  const visit = (n) => {
    if (!n) return;
    if (n.type === 'import_statement') {
      // import a.b, c  -> dotted_name children
      for (const c of n.namedChildren) {
        if (c.type === 'dotted_name' || c.type === 'aliased_import') out.push({ spec: c.text, kind: 'py-import' });
      }
    } else if (n.type === 'import_from_statement') {
      const mod = n.childForFieldName('module_name');
      if (mod) out.push({ spec: mod.text, kind: 'py-import', raw: mod.text, isFrom: true });
    }
    for (let i = 0; i < n.childCount; i++) visit(n.child(i));
  };
  visit(root);
  return out;
}

function collectGoImports(root) {
  const out = [];
  const visit = (n) => {
    if (!n) return;
    if (n.type === 'import_spec') {
      const p = n.childForFieldName('path');
      if (p) out.push({ spec: stringText(p), kind: 'go-import' });
    } else if (n.type === 'import_spec_list') {
      for (const c of n.namedChildren) if (c.type === 'import_spec') {
        const p = c.childForFieldName('path');
        if (p) out.push({ spec: stringText(p), kind: 'go-import' });
      }
    }
    for (let i = 0; i < n.childCount; i++) visit(n.child(i));
  };
  visit(root);
  return out;
}

function collectRustImports(root) {
  const out = [];
  const visit = (n) => {
    if (!n) return;
    if (n.type === 'use_declaration') {
      // use a::b::c; -> take full text minus 'use'/' ;'
      out.push({ spec: n.text.replace(/^use\s+/, '').replace(/;\s*$/, ''), kind: 'rust-use' });
    } else if (n.type === 'mod_item') {
      const name = n.childForFieldName('name');
      if (name) out.push({ spec: name.text, kind: 'rust-mod' });
    }
    for (let i = 0; i < n.childCount; i++) visit(n.child(i));
  };
  visit(root);
  return out;
}

function collectJavaImports(root) {
  const out = [];
  const visit = (n) => {
    if (!n) return;
    if (n.type === 'import_declaration') {
      const name = n.childForFieldName('name') || n.namedChild(0);
      // skip package_declaration handled separately; import only
      let txt = null;
      const scoped = n.childForFieldName('name');
      if (scoped) txt = scoped.text;
      else { const c = n.namedChildren.find((x) => x.type === 'scoped_identifier' || x.type === 'identifier'); if (c) txt = c.text; }
      if (txt) out.push({ spec: txt, kind: n.text.includes('static') ? 'java-static-import' : 'java-import' });
    }
    for (let i = 0; i < n.childCount; i++) visit(n.child(i));
  };
  visit(root);
  return out;
}

function collectCSharpImports(root) {
  const out = [];
  const visit = (n) => {
    if (!n) return;
    if (n.type === 'using_directive') {
      const name = n.childForFieldName('name');
      const q = n.namedChild(0);
      const txt = name ? name.text : (q ? q.text : null);
      if (txt) out.push({ spec: txt, kind: 'cs-using' });
    }
    for (let i = 0; i < n.childCount; i++) visit(n.child(i));
  };
  visit(root);
  return out;
}

function collectRubyImports(root) {
  const out = [];
  const visit = (n) => {
    if (!n) return;
    if (n.type === 'call' && n.childForFieldName('method')) {
      const m = n.childForFieldName('method');
      if (m.text === 'require' || m.text === 'require_relative' || m.text === 'load') {
        const args = n.childForFieldName('arguments');
        const first = args?.namedChild(0);
        if (first) out.push({ spec: stringText(first), kind: m.text === 'require_relative' ? 'ruby-require-relative' : 'ruby-require' });
      }
    }
    for (let i = 0; i < n.childCount; i++) visit(n.child(i));
  };
  visit(root);
  return out;
}

function collectPhpImports(root) {
  const out = [];
  const visit = (n) => {
    if (!n) return;
    if (n.type === 'namespace_use_declaration') {
      for (const clause of n.namedChildren) {
        if (clause.type === 'namespace_use_clause') {
          for (const c of clause.namedChildren) {
            if (c.type === 'qualified_name' || c.type === 'name') out.push({ spec: c.text.replace(/\\/g, '/'), kind: 'php-use' });
          }
        }
      }
    } else if (n.type === 'require_expression' || n.type === 'include_expression') {
      const first = n.namedChild(0);
      if (first) out.push({ spec: stringText(first), kind: 'php-require' });
    }
    for (let i = 0; i < n.childCount; i++) visit(n.child(i));
  };
  visit(root);
  return out;
}

const COLLECTORS = {
  javascript: collectJsImports, typescript: collectJsImports, tsx: collectJsImports,
  python: collectPythonImports, go: collectGoImports, rust: collectRustImports,
  java: collectJavaImports, c_sharp: collectCSharpImports,
  ruby: collectRubyImports, php: collectPhpImports,
};

/** Parse a file and return raw import specs, or null if unsupported. */
export async function parseImports(p, content) {
  const g = grammarForPath(p);
  if (!g) return null;
  const lang = await getLanguage(g.lang, g.wasm);
  if (!lang) return null;
  await ensureInit();
  parser.setLanguage(lang);
  const tree = parser.parse(content);
  if (!tree) return null;
  const collector = COLLECTORS[g.lang] || collectJsImports;
  return collector(tree.rootNode);
}

/** Extract route strings from source via AST (FastAPI/Flask/Express patterns). */
export async function parseRoutes(p, content) {
  const g = grammarForPath(p);
  if (!g) return null;
  const lang = await getLanguage(g.lang, g.wasm);
  if (!lang) return null;
  await ensureInit();
  parser.setLanguage(lang);
  const tree = parser.parse(content);
  if (!tree) return null;
  const routes = new Set();
  const visit = (n) => {
    if (!n) return;
    // Python decorator: @app.get("/x") -> decorator > call > arguments > string
    if (n.type === 'decorator') {
      const call = n.namedChild(0);
      if (call && call.type === 'call') {
        const fn = call.childForFieldName('function');
        const fnText = fn ? fn.text : '';
        if (/\.(get|post|put|patch|delete|websocket|head|route)$/.test(fnText)) {
          const args = call.childForFieldName('arguments');
          const first = args?.namedChild(0);
          const s = first ? stringText(first) : null;
          if (s && s.startsWith('/')) routes.add(s);
        }
      }
    }
    // route registrations: app.get('/x', ...), router.post('/y'), @anyvar.get("/z") (AST)
    if (n.type === 'call_expression') {
      const fn = n.childForFieldName('function');
      if (fn && fn.type === 'member_expression') {
        const prop = fn.childForFieldName('property');
        if (prop && /^(get|post|put|patch|delete|all|route|use|websocket|head)$/.test(prop.text)) {
          const args = n.childForFieldName('arguments');
          const first = args?.namedChild(0);
          const s = first ? stringText(first) : null;
          if (s && s.startsWith('/')) routes.add(s);
        }
      }
    }
    for (let i = 0; i < n.childCount; i++) visit(n.child(i));
  };
  visit(tree.rootNode);
  return [...routes].sort();
}

/** Extract exported symbol names via AST (def/class/export decls). */
export async function parseSymbols(p, content) {
  const g = grammarForPath(p);
  if (!g) return null;
  const lang = await getLanguage(g.lang, g.wasm);
  if (!lang) return null;
  await ensureInit();
  parser.setLanguage(lang);
  const tree = parser.parse(content);
  if (!tree) return null;
  const names = new Set();
  const add = (n) => { if (n && names.size < 12) names.add(n); };
  const visit = (node) => {
    if (!node) return;
    const t = node.type;
    if (t === 'function_definition' || t === 'function_declaration' || t === 'method_definition') {
      add(node.childForFieldName('name')?.text);
    } else if (t === 'class_definition' || t === 'class_declaration') {
      add(node.childForFieldName('name')?.text);
    } else if (t === 'export_statement') {
      // export const x = ... / export function y / export { a, b }
      for (const c of node.namedChildren) {
        if (c.type === 'export_clause') {
          for (const spec of c.namedChildren) add(spec.childForFieldName('name')?.text ?? spec.text);
        } else if (c.type === 'variable_declarator') {
          add(c.childForFieldName('name')?.text);
        } else if (c.type === 'function_declaration' || c.type === 'class_declaration' || c.type === 'lexical_declaration') {
          const decl = c.type === 'lexical_declaration' ? c.namedChild(0) : c;
          add(decl?.childForFieldName?.('name')?.text ?? decl?.text);
        }
      }
    } else if (g.lang === 'python' && (t === 'class_definition' || t === 'function_definition')) {
      add(node.childForFieldName('name')?.text);
    } else if (g.lang === 'python' && t === 'assignment' && node.child(0)?.type === 'identifier') {
      const left = node.child(0);
      if (/^[A-Z][A-Z0-9_]{2,}$/.test(left.text)) add(left.text);
    } else if (g.lang === 'go' && (t === 'function_declaration' || t === 'type_declaration')) {
      const d = node.childForFieldName('name');
      if (d) add(d.text);
    } else if (g.lang === 'rust' && (t === 'function_item' || t === 'struct_item' || t === 'impl_item')) {
      const d = node.childForFieldName('name');
      if (d) add(d.text);
    }
    for (let i = 0; i < node.childCount; i++) visit(node.child(i));
  };
  visit(tree.rootNode);
  return [...names];
}
