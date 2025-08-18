const vscode = require('vscode');

/**
 * Tracks the most recent stopped thread per debug session so we can query the focused frame.
 */
const lastStoppedThreadBySessionId = new Map();
const output = vscode.window.createOutputChannel('Test Snap');

/**
 * Utility to run a Debug Adapter Protocol request against the active debug session.
 * @param {string} command
 * @param {any} args
 */
async function dapRequest(command, args) {
  const session = vscode.debug.activeDebugSession;
  if (!session) {
    throw new Error('No active debug session');
  }
  output.appendLine(`[dap] ${command} ${JSON.stringify(args || {})}`);
  return await session.customRequest(command, args || {});
}

/**
 * Returns the top-most stack frame for the currently stopped thread that matches the given source path if possible.
 * Falls back to any available stopped thread.
 * @param {string|undefined} preferredSourcePath
 */
async function getFocusedStackFrame(preferredSourcePath) {
  const session = vscode.debug.activeDebugSession;
  if (!session) {
    throw new Error('No active debug session');
  }

  // Try known stopped thread first
  const knownThreadId = lastStoppedThreadBySessionId.get(session.id);
  if (knownThreadId) {
    try {
      const stack = await dapRequest('stackTrace', { threadId: knownThreadId, startFrame: 0, levels: 20 });
      if (stack && Array.isArray(stack.stackFrames) && stack.stackFrames.length > 0) {
        const frames = stack.stackFrames;
        if (preferredSourcePath) {
          const match = frames.find(f => (f.source && f.source.path) === preferredSourcePath);
          if (match) return match;
        }
        return frames[0];
      }
    } catch (_) {
      // ignore and try other threads
    }
  }

  // Otherwise probe threads to find one with frames
  const threadsResponse = await dapRequest('threads');
  const threads = (threadsResponse && Array.isArray(threadsResponse.threads)) ? threadsResponse.threads : [];
  for (const t of threads) {
    try {
      const stack = await dapRequest('stackTrace', { threadId: t.id, startFrame: 0, levels: 20 });
      if (stack && Array.isArray(stack.stackFrames) && stack.stackFrames.length > 0) {
        const frames = stack.stackFrames;
        if (preferredSourcePath) {
          const match = frames.find(f => (f.source && f.source.path) === preferredSourcePath);
          if (match) return match;
        }
        return frames[0];
      }
    } catch (_) {
      // ignore threads that are not stopped
    }
  }

  throw new Error('No stopped threads with stack frames');
}

/**
 * Recursively expands variables for a given variablesReference with limits.
 * @param {number} variablesReference
 * @param {number} depthLimit
 * @param {number} itemBudget
 */
async function expandVariables(variablesReference, depthLimit, itemBudget) {
  if (!variablesReference || depthLimit <= 0 || itemBudget <= 0) {
    return undefined;
  }

  async function fetchChildren(variablesReference, maxArrayItems) {
    // Try named + indexed filters when supported
    let named = [];
    let indexed = [];
    try {
      const r = await dapRequest('variables', { variablesReference, filter: 'named' });
      if (r && Array.isArray(r.variables)) named = r.variables;
    } catch (_) {}
    try {
      const r = await dapRequest('variables', { variablesReference, filter: 'indexed', start: 0, count: maxArrayItems });
      if (r && Array.isArray(r.variables)) indexed = r.variables;
    } catch (_) {}

    if ((named.length + indexed.length) === 0) {
      // Fallback to default request
      const r = await dapRequest('variables', { variablesReference });
      return (r && Array.isArray(r.variables)) ? r.variables : [];
    }

    // Merge named then indexed (avoid duplicates by name)
    const byName = new Map();
    for (const v of named) byName.set(v.name, v);
    for (const v of indexed) if (!byName.has(v.name)) byName.set(v.name, v);
    return Array.from(byName.values());
  }

  const maxArrayItems = vscode.workspace.getConfiguration('testSnap').get('maxArrayItems', 50);
  const vars = await fetchChildren(variablesReference, maxArrayItems);

  const result = {};
  for (const v of vars) {
    if (itemBudget <= 0) break;
    itemBudget -= 1;

    const name = v.name;
    const hasChildren = v.variablesReference && v.variablesReference > 0;
    if (hasChildren) {
      result[name] = await expandVariables(v.variablesReference, depthLimit - 1, itemBudget);
    } else {
      result[name] = normalizeLeafValue(v.value, v.type);
    }
  }
  return result;
}

function normalizeLeafValue(valueString, typeString) {
  if (typeof valueString !== 'string') return valueString;
  const v = valueString.trim();
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  // Strip surrounding quotes if present
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith('\'') && v.endsWith('\''))) {
    return v.slice(1, -1);
  }
  return v;
}

/**
 * Evaluates JSON.stringify for a variable in the given frame and parses it back to an object/value.
 * Handles circular references by marking them as "[Circular]".
 * @param {number} frameId
 * @param {string} varNameOrExpr e.g. "this" or an identifier
 * @returns {Promise<any|undefined>}
 */
async function evaluateJSONStringifyForVar(frameId, varNameOrExpr) {
  try {
    const expr = `(function(v){try{const s=new WeakSet();return JSON.stringify(v,function(k,val){if(typeof val==='object'&&val!==null){if(s.has(val))return '[Circular]';s.add(val);}return val;});}catch(e){return undefined}})(${varNameOrExpr})`;
    const r = await dapRequest('evaluate', { expression: expr, frameId, context: 'repl' });
    if (!r || typeof r.result !== 'string') return undefined;
    const res = r.result.trim();
    if (res === 'undefined') return undefined;
    if (res === 'null') return null;
    // res is typically a quoted JS string containing JSON
    // Parse once to get the inner JSON string, then parse again to the object
    let first;
    try { first = JSON.parse(res); } catch (_) { first = undefined; }
    if (typeof first === 'string') {
      try { return JSON.parse(first); } catch (_) { return first; }
    }
    if (first !== undefined) return first;
    // Fallback naive stripping of quotes
    if ((res.startsWith('"') && res.endsWith('"')) || (res.startsWith('\'') && res.endsWith('\''))) {
      const inner = res.slice(1, -1);
      try { return JSON.parse(inner); } catch (_) { return inner; }
    }
    return undefined;
  } catch (_) {
    return undefined;
  }
}

/**
 * Gathers variables for the current frame, optionally filtering to arguments only guided by provided paramNames.
 * @param {boolean} argumentsOnly
 * @param {string[]|undefined} paramNames
 */
async function gatherFrameVariables(argumentsOnly, paramNames) {
  const editor = vscode.window.activeTextEditor;
  const preferredPath = editor ? editor.document.uri.fsPath : undefined;
  const frame = await getFocusedStackFrame(preferredPath);
  output.appendLine(`[gather] frame id=${frame.id} name=${frame.name}`);

  const scopesResponse = await dapRequest('scopes', { frameId: frame.id });
  const scopes = (scopesResponse && Array.isArray(scopesResponse.scopes)) ? scopesResponse.scopes : [];
  output.appendLine(`[gather] scopes=${scopes.map(s => s.name).join(', ')}`);

  const depthLimit = vscode.workspace.getConfiguration('testSnap').get('maxExpandDepth', 2);
  const itemBudgetConfig = vscode.workspace.getConfiguration('testSnap').get('maxItems', 200);
  const maxArrayItems = vscode.workspace.getConfiguration('testSnap').get('maxArrayItems', 50);

  const isArgsScope = (name) => /arg/i.test(name) || /parameter/i.test(name);
  const isLocalScope = (name) => /local/i.test(name) || /variable/i.test(name) || /block/i.test(name);

  const chosen = scopes.filter(s => (argumentsOnly && !paramNames?.length) ? isArgsScope(s.name) : (isArgsScope(s.name) || isLocalScope(s.name)));

  // Helper to fetch only first-level variables of a scope
  async function fetchChildrenShallow(variablesReference, maxArray) {
    let named = [];
    let indexed = [];
    try {
      const r = await dapRequest('variables', { variablesReference, filter: 'named' });
      if (r && Array.isArray(r.variables)) named = r.variables;
    } catch (_) {}
    try {
      const r = await dapRequest('variables', { variablesReference, filter: 'indexed', start: 0, count: maxArray });
      if (r && Array.isArray(r.variables)) indexed = r.variables;
    } catch (_) {}
    if ((named.length + indexed.length) === 0) {
      const r = await dapRequest('variables', { variablesReference });
      return (r && Array.isArray(r.variables)) ? r.variables : [];
    }
    const byName = new Map();
    for (const v of named) byName.set(v.name, v);
    for (const v of indexed) if (!byName.has(v.name)) byName.set(v.name, v);
    return Array.from(byName.values());
  }

  const merged = {};
  let remaining = itemBudgetConfig;

  for (const s of chosen) {
    if (remaining <= 0) break;
    const vars = await fetchChildrenShallow(s.variablesReference, maxArrayItems);
    for (const v of vars) {
      if (remaining <= 0) break;
      const name = v.name;
      // If focusing on args-only with a param list, skip non-params early
      if (argumentsOnly && Array.isArray(paramNames) && paramNames.length && !paramNames.includes(name)) {
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(merged, name)) continue;

      remaining -= 1;

      let value;
      const isIdent = name === 'this' || /^[_$a-zA-Z][_$a-zA-Z\d]*$/.test(name);
      if (isIdent) {
        value = await evaluateJSONStringifyForVar(frame.id, name);
      }
      if (value === undefined) {
        if (v.variablesReference && v.variablesReference > 0) {
          // Could not stringify (e.g., BigInt or adapter limitations); keep a safe placeholder
          value = null;
        } else {
          value = normalizeLeafValue(v.value, v.type);
        }
      }
      merged[name] = value;
    }
  }

  if (argumentsOnly) {
    if (paramNames && paramNames.length) {
      const filtered = {};
      for (const name of paramNames) {
        if (name in merged) {
          filtered[name] = merged[name];
        }
      }
      return filtered;
    }
    // Fallback heuristic: exclude common locals like 'this'
    if (Object.prototype.hasOwnProperty.call(merged, 'this')) {
      delete merged['this'];
    }
    return merged;
  }

  return merged;
}

/**
 * Split a list by top-level commas, ignoring nested parentheses and brackets.
 */
function splitTopLevelComma(text) {
  const parts = [];
  let depthParen = 0;
  let depthBracket = 0;
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);

    if (ch === ',' && depthParen === 0 && depthBracket === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim().length) parts.push(current.trim());
  return parts;
}

/**
 * Attempts to parse function parameter names for the enclosing function at position.
 * Supports common JS/TS forms (function declaration, function expression, method, arrow function) best-effort.
 * @returns {Promise<string[]|undefined>}
 */
async function extractEnclosingParamNames(document, position) {
  try {
    const result = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', document.uri);
    if (!result) return await extractParamsByRegexAroundPosition(document, position);

    /** @type {import('vscode').DocumentSymbol[]} */
    let docSymbols;
    if (Array.isArray(result) && result.length && 'range' in result[0]) {
      docSymbols = result;
    } else if (Array.isArray(result) && result.length && 'location' in result[0]) {
      // Convert SymbolInformation[] to DocumentSymbol-like by grouping is complex; skip
      docSymbols = [];
    } else {
      docSymbols = [];
    }

    function findEnclosingFunctionSymbol(symbols) {
      for (const sym of symbols) {
        const isFunc = sym.kind === vscode.SymbolKind.Function || sym.kind === vscode.SymbolKind.Method;
        if (isFunc && sym.range.contains(position)) {
          return sym;
        }
        if (sym.children && sym.children.length) {
          const child = findEnclosingFunctionSymbol(sym.children);
          if (child) return child;
        }
      }
      return undefined;
    }

    const funcSym = findEnclosingFunctionSymbol(docSymbols);
    if (!funcSym) return await extractParamsByRegexAroundPosition(document, position);

    const start = funcSym.range.start;
    const end = new vscode.Position(Math.min(start.line + 10, document.lineCount - 1), 0);
    const headerText = document.getText(new vscode.Range(start, end));

    // Try multiple regexes
    const patterns = [
      /function\s+[_$a-zA-Z\d]+\s*\(([^)]*)\)/, // function decl
      /(?:async\s+)?[_$a-zA-Z\d]+\s*\(([^)]*)\)\s*[^\{]*\{/, // method shorthand with optional return type
      /=>\s*\{?/, // arrow (will handle single param separately)
    ];

    let paramsSection = undefined;
    for (const re of patterns) {
      const m = re.exec(headerText);
      if (m && m[1] !== undefined) {
        paramsSection = m[1];
        break;
      }
    }

    if (paramsSection === undefined) {
      // Try single-parameter arrow function: name => {
      const single = /\b([_$a-zA-Z][_$a-zA-Z\d]*)\s*=>/.exec(headerText);
      if (single) {
        return [single[1]];
      }
      return await extractParamsByRegexAroundPosition(document, position);
    }

    // Split by commas, remove default values, spreads, and TypeScript types
    const raw = splitTopLevelComma(paramsSection);
    const names = raw
      .map(s => s.trim())
      .filter(Boolean)
      .map(s => s.replace(/=[^,]*/g, '').trim())
      .map(s => s.replace(/^\.\.\./, '').trim())
      .map(s => s.split(':')[0].trim())
      .map(s => {
        // Keep only a simple identifier token
        const m = /([_$a-zA-Z][_$a-zA-Z\d]*)$/.exec(s);
        return m ? m[1] : '';
      })
      .filter(Boolean);

    return names;
  } catch (e) {
    output.appendLine(`[extract-params] error ${String(e && e.message ? e.message : e)}`);
    return await extractParamsByRegexAroundPosition(document, position);
  }
}

/**
 * Regex fallback to extract parameter names by scanning around the cursor for a function/method header.
 * @returns {Promise<string[]|undefined>}
 */
async function extractParamsByRegexAroundPosition(document, position) {
  try {
    const startLine = Math.max(0, position.line - 50);
    const endLine = Math.min(document.lineCount - 1, position.line + 5);
    const range = new vscode.Range(new vscode.Position(startLine, 0), new vscode.Position(endLine, 1000));
    const text = document.getText(range);
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // class method or function decl (allow optional return type before brace)
      const m1 = /(?:async\s+)?([_$a-zA-Z][_$a-zA-Z\d]*)\s*\(([^)]*)\)\s*[^\{]*\{/.exec(line);
      const m2 = /function\s+([_$a-zA-Z][_$a-zA-Z\d]*)\s*\(([^)]*)\)/.exec(line);
      if (m1 || m2) {
        const params = (m1 ? m1[2] : m2[2]) || '';
        const names = splitTopLevelComma(params)
          .map(s => s.trim())
          .filter(Boolean)
          .map(s => s.replace(/=[^,]*/g, '').trim())
          .map(s => s.replace(/^\.\.\./, '').trim())
          .map(s => s.split(':')[0].trim())
          .map(s => {
            const m = /([_$a-zA-Z][_$a-zA-Z\d]*)$/.exec(s);
            return m ? m[1] : '';
          })
          .filter(Boolean);
        return names.length ? names : undefined;
      }
    }
    return undefined;
  } catch (_) {
    return undefined;
  }
}

/**
 * Returns the range and text for the enclosing function/method at a position, with a fallback window.
 * @returns {Promise<{ range: import('vscode').Range, text: string }|undefined>}
 */
async function getEnclosingFunctionRangeAndText(document, position) {
  try {
    const result = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', document.uri);
    /** @type {import('vscode').DocumentSymbol[]} */
    const symbols = Array.isArray(result) && result.length && 'range' in result[0] ? result : [];

    function findEnclosingFunctionSymbol(symbols) {
      for (const sym of symbols) {
        const isFunc = sym.kind === vscode.SymbolKind.Function || sym.kind === vscode.SymbolKind.Method;
        if (isFunc && sym.range.contains(position)) {
          return sym;
        }
        if (sym.children && sym.children.length) {
          const child = findEnclosingFunctionSymbol(sym.children);
          if (child) return child;
        }
      }
      return undefined;
    }

    const funcSym = findEnclosingFunctionSymbol(symbols);
    if (funcSym) {
      return { range: funcSym.range, text: document.getText(funcSym.range) };
    }
  } catch (_) {}

  // Fallback: scan a window around the cursor
  const startLine = Math.max(0, position.line - 120);
  const endLine = Math.min(document.lineCount - 1, position.line + 120);
  const range = new vscode.Range(new vscode.Position(startLine, 0), new vscode.Position(endLine, 1000));
  const text = document.getText(range);
  return { range, text };
}

/**
 * Builds a markdown prompt to ask an AI to create unit and regression tests.
 * Includes method source, captured variables, and guidance to ask clarifying questions.
 */
function buildTestPromptMarkdown(opts) {
  const {
    functionName,
    filePath,
    languageId,
    functionSource,
    entryParamsJson,
    allVarsJson,
    origins // Record<string,string>
  } = opts;

  const lang = typeof languageId === 'string' && languageId ? languageId : 'javascript';

  const candidateHints = [];
  try {
    const vars = JSON.parse(allVarsJson || '{}') || {};
    const names = Object.keys(vars || {});
    for (const k of names) {
      if (/^(result|output|response|res|value|retval|data)$/i.test(k)) candidateHints.push(k);
    }
  } catch (_) {}

  const originLines = origins && Object.keys(origins).length
    ? Object.entries(origins).map(([k, v]) => `- ${k} <= ${v}()`).join('\n')
    : '';

  const candidatesBlock = [
    ...(candidateHints.length ? [`- Candidate observable values: ${candidateHints.join(', ')}`] : []),
    ...(originLines ? ['- Value origins:', originLines] : [])
  ].join('\n');

  return [
    `You are given a method and a runtime snapshot. Please generate thorough unit tests and a regression test for the method.`,
    ``,
    `If you can confidently infer the primary assertion target (e.g., a return value like "result" or "output", or a clear side effect), proceed. Otherwise, first ask me which value or side-effect should be used for regression verification (return value, thrown error, mutated object field, DB call count, HTTP response, etc.).`,
    ``,
    `Prefer minimal mocking, isolate external side effects, and cover nominal and edge cases.`,
    ``,
    `Context:`,
    `- Method: ${functionName || '(unknown)'} `,
    `- File: ${filePath || '(unknown)'} `,
    candidatesBlock ? candidatesBlock : '',
    ``,
    `Method source:`,
    '```' + lang,
    functionSource || '// (method source not found)',
    '```',
    ``,
    `Captured entry parameters (from current paused frame):`,
    '```json',
    entryParamsJson || '{}',
    '```',
    ``,
    `Captured local variables and scope (from current paused frame):`,
    '```json',
    allVarsJson || '{}',
    '```',
    ``,
    `Deliverables:`,
    `- Unit tests for nominal and edge cases.`,
    `- A regression test that asserts the agreed primary observable. If unclear, ask me which property/side-effect to verify.`,
    `- Brief explanation of chosen assertions and any assumptions.`,
  ].filter(Boolean).join('\n');
}

/**
 * Extracts simple assignment origins within the enclosing function: varName => calleeName
 * Matches patterns like: "const x = foo(...)", "let x = foo(...)\n", "x = foo(...)".
 * @returns {Promise<Record<string,string>>}
 */
async function extractAssignmentOrigins(document, position) {
  try {
    const result = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', document.uri);
    /** @type {import('vscode').DocumentSymbol[]} */
    const symbols = Array.isArray(result) && result.length && 'range' in result[0] ? result : [];

    function findEnclosingFunctionSymbol(symbols) {
      for (const sym of symbols) {
        const isFunc = sym.kind === vscode.SymbolKind.Function || sym.kind === vscode.SymbolKind.Method;
        if (isFunc && sym.range.contains(position)) {
          return sym;
        }
        if (sym.children && sym.children.length) {
          const child = findEnclosingFunctionSymbol(sym.children);
          if (child) return child;
        }
      }
      return undefined;
    }

    let text;
    const funcSym = findEnclosingFunctionSymbol(symbols);
    if (funcSym) {
      text = document.getText(funcSym.range);
    } else {
      // Fallback: scan a window around the cursor
      const startLine = Math.max(0, position.line - 120);
      const endLine = Math.min(document.lineCount - 1, position.line + 120);
      const range = new vscode.Range(new vscode.Position(startLine, 0), new vscode.Position(endLine, 1000));
      text = document.getText(range);
    }

    const origins = {};
    const calleePattern = "(?:[_$a-zA-Z][_$a-zA-Z\\d]*)(?:\\.[_$a-zA-Z][_$a-zA-Z\\d]*)*";
    const declAssign = new RegExp(`\\b(?:const|let|var)\\s+([_$a-zA-Z][_$a-zA-Z\\d]*)\\s*=\\s*(?:await\\s+)?(${calleePattern})\\s*\\(`, 'g');
    const simpleAssign = new RegExp(`\\b([_$a-zA-Z][_$a-zA-Z\\d]*)\\s*=\\s*(?:await\\s+)?(${calleePattern})\\s*\\(`, 'g');
    const thisPropAssign = new RegExp(`\\bthis\\.([_$a-zA-Z][_$a-zA-Z\\d]*)\\s*=\\s*(?:await\\s+)?(${calleePattern})\\s*\\(`, 'g');

    // Array destructuring with Promise.all
    const destructAll = /\b(?:const|let|var)\s*\([^\)]*\)|\b(?:const|let|var)\s*\[([^\]]+)\]\s*=\s*(?:await\s+)?Promise\.all\s*\(\s*\[([\s\S]*?)\]\s*\)/g;

    let m;
    while ((m = declAssign.exec(text)) !== null) {
      const varName = m[1];
      const callee = m[2];
      if (varName && callee) origins[varName] = callee;
    }
    while ((m = simpleAssign.exec(text)) !== null) {
      const varName = m[1];
      const callee = m[2];
      if (varName && callee) origins[varName] = callee;
    }
    while ((m = thisPropAssign.exec(text)) !== null) {
      const prop = m[1];
      const callee = m[2];
      if (prop && callee) origins[`this.${prop}`] = callee;
    }

    while ((m = destructAll.exec(text)) !== null) {
      const varList = m[1];
      const callsList = m[2];
      if (!varList || !callsList) continue;
      const vars = splitTopLevelComma(varList).map(s => s.replace(/[\[\]\s]/g, '')).filter(Boolean);
      const calls = splitTopLevelComma(callsList);
      for (let i = 0; i < Math.min(vars.length, calls.length); i++) {
        const varName = vars[i];
        const callExpr = calls[i];
        const calleeMatch = new RegExp(`(${calleePattern})\\s*\\(`).exec(callExpr);
        if (varName && calleeMatch && calleeMatch[1]) {
          origins[varName] = calleeMatch[1];
        }
      }
    }

    return origins;
  } catch (e) {
    output.appendLine(`[extract-origins] error ${String(e && e.message ? e.message : e)}`);
    return {};
  }
}

/**
 * Builds a Markdown hover with command links.
 */
function buildHover(document, position, symbolName) {
  const args = { symbolName, uri: document.uri.toString(), position: { line: position.line, character: position.character } };
  const copyAllUri = vscode.Uri.parse(`command:test-snap.copyAllForCurrentMethod?${encodeURIComponent(JSON.stringify(args))}`);
  const copyParamsUri = vscode.Uri.parse(`command:test-snap.copyEntryParamsForCurrentMethod?${encodeURIComponent(JSON.stringify(args))}`);
  const testPromptUri = vscode.Uri.parse(`command:test-snap.createTestPromptForCurrentMethod?${encodeURIComponent(JSON.stringify(args))}`);

  const md = new vscode.MarkdownString();
  md.isTrusted = true;
  md.appendMarkdown(`$(debug) Test Snap for \`${symbolName}\`\n\n`);
  md.appendMarkdown(`- [Copy all variables](${copyAllUri})\n`);
  md.appendMarkdown(`- [Copy entry params](${copyParamsUri})\n`);
  md.appendMarkdown(`- [Create test prompt](${testPromptUri})`);
  return new vscode.Hover(md);
}

/**
 * Attempts to find a function/method symbol at a given position.
 * @returns {Promise<string|undefined>} symbol name
 */
async function getEnclosingFunctionSymbolName(document, position) {
  try {
    const result = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', document.uri);
    if (!result) return await regexInferFunctionName(document, position);

    /** @type {(import('vscode').DocumentSymbol|import('vscode').SymbolInformation)[]} */
    const symbols = Array.isArray(result) ? result : [];

    /**
     * @param {import('vscode').DocumentSymbol[]} docSymbols
     */
    function findInDocumentSymbols(docSymbols) {
      for (const sym of docSymbols) {
        if (sym.kind === vscode.SymbolKind.Function || sym.kind === vscode.SymbolKind.Method) {
          if (sym.range.contains(position)) {
            return sym.name;
          }
        }
        if (sym.children && sym.children.length) {
          const name = findInDocumentSymbols(sym.children);
          if (name) return name;
        }
      }
      return undefined;
    }

    if (symbols.length && 'location' in symbols[0]) {
      // SymbolInformation[]
      for (const info of symbols) {
        if ((info.kind === vscode.SymbolKind.Function || info.kind === vscode.SymbolKind.Method) && info.location.range.contains(position)) {
          return info.name;
        }
      }
    } else if (symbols.length && 'range' in symbols[0]) {
      // DocumentSymbol[]
      const name = findInDocumentSymbols(symbols);
      if (name) return name;
    }
  } catch (_) {
    // ignore errors
  }
  return await regexInferFunctionName(document, position);
}

/**
 * Regex fallback to infer an enclosing function/method name when symbols are not available.
 * @returns {Promise<string|undefined>}
 */
async function regexInferFunctionName(document, position) {
  const startLine = Math.max(0, position.line - 50);
  const endLine = Math.min(document.lineCount - 1, position.line + 5);
  const range = new vscode.Range(new vscode.Position(startLine, 0), new vscode.Position(endLine, 1000));
  const text = document.getText(range);
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m1 = /(?:async\s+)?([_$a-zA-Z][_$a-zA-Z\d]*)\s*\(([^)]*)\)\s*[^\{]*\{/.exec(line);
    const m2 = /function\s+([_$a-zA-Z][_$a-zA-Z\d]*)\s*\(/.exec(line);
    if (m1) return m1[1];
    if (m2) return m2[1];
  }
  return undefined;
}

class DebugCatchCodeLensProvider {
  constructor() {
    /** @type {vscode.CodeLens[]} */
    this._lenses = [];
    this._onDidChangeCodeLenses = new vscode.EventEmitter();
    this.onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;
  }

  refresh() {
    this._onDidChangeCodeLenses.fire();
  }

  async provideCodeLenses(document, token) {
    if (!vscode.debug.activeDebugSession) return [];
    // Quick check for stopped state via threads; if none return
    try {
      await vscode.debug.activeDebugSession.customRequest('threads');
    } catch (_) {
      return [];
    }

    let result;
    try {
      result = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', document.uri);
    } catch (_) {
      result = undefined;
    }

    const lenses = [];
    const makeLensesAtRange = (range) => {
      const pos = range.start;
      const args = { uri: document.uri.toString(), position: { line: pos.line, character: pos.character } };
      lenses.push(new vscode.CodeLens(new vscode.Range(range.start, range.start), {
        title: '$(debug) Copy all variables',
        command: 'test-snap.copyAllForCurrentMethod',
        arguments: [args]
      }));
      lenses.push(new vscode.CodeLens(new vscode.Range(range.start, range.start), {
        title: '$(symbol-parameter) Copy entry params',
        command: 'test-snap.copyEntryParamsForCurrentMethod',
        arguments: [args]
      }));
      lenses.push(new vscode.CodeLens(new vscode.Range(range.start, range.start), {
        title: '$(beaker) Create test prompt',
        command: 'test-snap.createTestPromptForCurrentMethod',
        arguments: [args]
      }));
    };

    if (Array.isArray(result) && result.length) {
      if ('range' in result[0]) {
        // DocumentSymbol[]
        const walk = (symbols) => {
          for (const sym of symbols) {
            if (sym.kind === vscode.SymbolKind.Function || sym.kind === vscode.SymbolKind.Method) {
              makeLensesAtRange(sym.range);
            }
            if (sym.children && sym.children.length) {
              walk(sym.children);
            }
          }
        };
        walk(result);
      } else if ('location' in result[0]) {
        // SymbolInformation[]
        for (const info of result) {
          if (info.kind === vscode.SymbolKind.Function || info.kind === vscode.SymbolKind.Method) {
            makeLensesAtRange(info.location.range);
          }
        }
      }
    }

    return lenses;
  }
}

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  output.appendLine('Test Snap activated');

  // Track stopped threads to know the focused thread (best-effort)
  context.subscriptions.push(vscode.debug.onDidChangeActiveDebugSession(session => {
    if (session) output.appendLine(`[session] active=${session.name}`);
  }));

  // CodeLens provider for persistent actions when stopped
  const codeLensProvider = new DebugCatchCodeLensProvider();
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, codeLensProvider)
  );
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => codeLensProvider.refresh()));
  context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(() => codeLensProvider.refresh()));
  context.subscriptions.push(vscode.debug.onDidChangeActiveDebugSession(() => codeLensProvider.refresh()));
  context.subscriptions.push(vscode.debug.onDidStartDebugSession(() => codeLensProvider.refresh()));
  context.subscriptions.push(vscode.debug.onDidTerminateDebugSession(() => codeLensProvider.refresh()));

  // Commands
  context.subscriptions.push(vscode.commands.registerCommand('test-snap.copyAllForCurrentMethod', async (args) => {
    try {
      if (!vscode.debug.activeDebugSession) {
        vscode.window.showWarningMessage('No active debug session');
        return;
      }
      // Try to extract param names and assignment origins
      let paramNames;
      let origins = {};
      let doc, pos;
      if (args && args.uri && args.position) {
        doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(args.uri));
        pos = new vscode.Position(args.position.line, args.position.character);
      } else if (vscode.window.activeTextEditor) {
        doc = vscode.window.activeTextEditor.document;
        pos = vscode.window.activeTextEditor.selection.active;
      }
      if (doc && pos) {
        paramNames = await extractEnclosingParamNames(doc, pos);
        origins = await extractAssignmentOrigins(doc, pos);
      }

      const data = await gatherFrameVariables(false, paramNames);
      const text = JSON.stringify(data, null, 2);
      output.appendLine(`[copy-all] length=${text.length}`);
      await vscode.env.clipboard.writeText(text);
      const repl = vscode.debug.activeDebugConsole;
      const showOrigins = vscode.workspace.getConfiguration('testSnap').get('showOrigins', true);
      if (repl && typeof repl.appendLine === 'function') {
        repl.appendLine('Test Snap — Copied all variables:');
        repl.appendLine(text);
        if (showOrigins && origins && Object.keys(origins).length) {
          repl.appendLine('Origins:');
          for (const [varName, callee] of Object.entries(origins)) {
            // Check top-level var
            if (Object.prototype.hasOwnProperty.call(data, varName)) {
              repl.appendLine(`  ${varName} <= ${callee}()`);
              continue;
            }
            // Check under this
            if (data && typeof data === 'object' && Object.prototype.hasOwnProperty.call(data, 'this')) {
              const thisObj = data['this'];
              if (thisObj && typeof thisObj === 'object' && Object.prototype.hasOwnProperty.call(thisObj, varName)) {
                repl.appendLine(`  this.${varName} <= ${callee}()`);
              }
            }
          }
        }
      } else {
        output.appendLine('[console] Not available; content below:');
        output.appendLine(text);
      }
    } catch (err) {
      output.appendLine(`[error] copy-all ${String(err && err.message ? err.message : err)}`);
      vscode.window.showErrorMessage(`Test Snap failed: ${err && err.message ? err.message : String(err)}`);
    }
  }));

  context.subscriptions.push(vscode.commands.registerCommand('test-snap.copyEntryParamsForCurrentMethod', async (args) => {
    try {
      if (!vscode.debug.activeDebugSession) {
        vscode.window.showWarningMessage('No active debug session');
        return;
      }
      let paramNames;
      if (args && args.uri && args.position) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(args.uri));
        const pos = new vscode.Position(args.position.line, args.position.character);
        paramNames = await extractEnclosingParamNames(doc, pos);
      } else if (vscode.window.activeTextEditor) {
        paramNames = await extractEnclosingParamNames(vscode.window.activeTextEditor.document, vscode.window.activeTextEditor.selection.active);
      }

      const data = await gatherFrameVariables(true, paramNames);
      const text = JSON.stringify(data, null, 2);
      output.appendLine(`[copy-params] names=${JSON.stringify(paramNames || [])} length=${text.length}`);
      await vscode.env.clipboard.writeText(text);
      const repl = vscode.debug.activeDebugConsole;
      if (repl && typeof repl.appendLine === 'function') {
        repl.appendLine('Test Snap — Copied entry parameters:');
        repl.appendLine(text);
      } else {
        output.appendLine('[console] Not available; content below:');
        output.appendLine(text);
      }
    } catch (err) {
      output.appendLine(`[error] copy-params ${String(err && err.message ? err.message : err)}`);
      vscode.window.showErrorMessage(`Test Snap failed: ${err && err.message ? err.message : String(err)}`);
    }
  }));

  context.subscriptions.push(vscode.commands.registerCommand('test-snap.createTestPromptForCurrentMethod', async (args) => {
    try {
      if (!vscode.debug.activeDebugSession) {
        vscode.window.showWarningMessage('No active debug session');
        return;
      }

      // Acquire document/position
      let doc, pos;
      if (args && args.uri && args.position) {
        doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(args.uri));
        pos = new vscode.Position(args.position.line, args.position.character);
      } else if (vscode.window.activeTextEditor) {
        doc = vscode.window.activeTextEditor.document;
        pos = vscode.window.activeTextEditor.selection.active;
      } else {
        vscode.window.showWarningMessage('No active editor');
        return;
      }

      // Gather names, origins, function details
      const [paramNames, origins, funcName] = await Promise.all([
        extractEnclosingParamNames(doc, pos),
        extractAssignmentOrigins(doc, pos),
        getEnclosingFunctionSymbolName(doc, pos)
      ]);
      const funcRangeAndText = await getEnclosingFunctionRangeAndText(doc, pos);

      // Gather runtime state
      const [entryParams, allVars] = await Promise.all([
        gatherFrameVariables(true, paramNames),
        gatherFrameVariables(false, paramNames)
      ]);

      const entryParamsJson = JSON.stringify(entryParams ?? {}, null, 2);
      const allVarsJson = JSON.stringify(allVars ?? {}, null, 2);

      const prompt = buildTestPromptMarkdown({
        functionName: funcName,
        filePath: doc.uri.fsPath,
        languageId: doc.languageId,
        functionSource: funcRangeAndText ? funcRangeAndText.text : undefined,
        entryParamsJson,
        allVarsJson,
        origins
      });

      await vscode.env.clipboard.writeText(prompt);

      const repl = vscode.debug.activeDebugConsole;
      if (repl && typeof repl.appendLine === 'function') {
        repl.appendLine('Test Snap — Created test prompt (copied to clipboard):');
        repl.appendLine(prompt);
      } else {
        output.appendLine('[console] Not available; content below:');
        output.appendLine(prompt);
      }

      vscode.window.showInformationMessage('Test prompt copied to clipboard!');

    } catch (err) {
      output.appendLine(`[error] create-test-prompt ${String(err && err.message ? err.message : err)}`);
      vscode.window.showErrorMessage(`Test Snap failed: ${err && err.message ? err.message : String(err)}`);
    }
  }));

  // Hover provider for files only
  const hoverProvider = {
    provideHover: async (document, position, token) => {
      if (!vscode.debug.activeDebugSession) return undefined;
      let symbolName = await getEnclosingFunctionSymbolName(document, position);
      if (!symbolName) {
        try {
          const frame = await getFocusedStackFrame(document.uri.fsPath);
          if (frame && frame.source && frame.source.path === document.uri.fsPath) {
            output.appendLine(`[hover] falling back to frame.name=${frame.name} at line=${frame.line}`);
            symbolName = frame.name || 'current frame';
          }
        } catch (e) {
          output.appendLine(`[hover] no symbol and no frame match: ${String(e && e.message ? e.message : e)}`);
        }
      }
      if (!symbolName) return undefined;
      return buildHover(document, position, symbolName);
    }
  };

  context.subscriptions.push(
    vscode.languages.registerHoverProvider({ scheme: 'file' }, hoverProvider)
  );
}

function deactivate() {}

module.exports = {
  activate,
  deactivate
}; 