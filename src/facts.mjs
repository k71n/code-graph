// CodeGlobe's own static analysis for TypeScript and JavaScript. The TypeScript compiler parses and resolves names;
// the graph is built here:
//   - direct calls, `new`, getters and setters, JSX components
//   - calls on interfaces and base classes, followed to every override (class hierarchy analysis)
//   - calls through variables, parameters, props and tables of functions (value flow, repeated until nothing changes)
//   - where each function throws, and under which conditions
// Edges are "sure" when the code allows one target only; otherwise they say how they could happen.
import ts from 'typescript';

const ROUNDS = 6; // value flow settles in two or three rounds on ordinary code
const MAX_VALUES = 40; // a variable holding more functions than this tells nothing useful

const isFn = (n) => !!n && (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n));
const bare = (e) => { while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isAwaitExpression(e) || ts.isSatisfiesExpression?.(e))) e = e.expression; return e; };
const short = (s, n = 90) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

/**
 * @param files     [{ abs, fi }] the TypeScript/JavaScript files
 * @param symbolAt  (fi, line, character) -> CodeGlobe symbol whose name starts there, or undefined
 * @param moduleOf  (fi) -> the symbol that stands for code outside any function
 */
export function analyzeCalls({ files, options, symbolAt, moduleOf }) {
  const fileIndex = new Map(files.map((f) => [f.abs, f.fi]));
  const program = ts.createProgram(files.map((f) => f.abs), { ...options, allowJs: true, noEmit: true, skipLibCheck: true });
  const checker = program.getTypeChecker();
  const sources = program.getSourceFiles().filter((s) => fileIndex.has(s.fileName));

  // ---- declarations and CodeGlobe symbols ----------------------------------------------------
  const symOf = (decl) => {
    // a constructor has no name node; the language server marks it at its keyword
    const name = decl && ts.isConstructorDeclaration(decl) ? decl.getChildren().find((c) => c.kind === ts.SyntaxKind.ConstructorKeyword) : decl?.name ?? (isFn(decl) ? decl : undefined); // the language server marks an anonymous function where it starts
    if (!name) return undefined;
    const source = decl.getSourceFile(), fi = fileIndex.get(source.fileName);
    if (fi === undefined) return undefined;
    const at = source.getLineAndCharacterOfPosition(name.getStart(source));
    return symbolAt(fi, at.line, at.character);
  };
  const owner = (node) => {
    for (let n = node; n; n = n.parent) {
      if (ts.isConstructorDeclaration(n)) { const s = symOf(n) ?? symOf(n.parent); if (s !== undefined) return s; }
      const s = (isFn(n) || ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isPropertyAssignment(n) || ts.isClassDeclaration(n)) ? symOf(n) : undefined;
      // a local variable is part of its function, not a place of its own
      if (s !== undefined && !(ts.isVariableDeclaration(n) && !isFn(bare(n.initializer)) && ts.findAncestor(n.parent, isFn))) return s;
    }
    return moduleOf(fileIndex.get(node.getSourceFile().fileName));
  };
  const symbolOf = (node) => {
    let s = checker.getSymbolAtLocation(node);
    if (s && s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s);
    return s;
  };
  // what a function value is called by: `const save = () => {}` is `save`
  const nameOfFn = (fn) => {
    const p = fn.parent;
    return p && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && bare(p.initializer) === fn ? p : fn;
  };
  // the functions a declaration is by itself
  const declared = (sym) => (sym?.declarations || []).flatMap((d) => {
    if (isFn(d) && d.body) return [d];
    if (ts.isClassDeclaration(d)) return [d];
    const init = (ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d) || ts.isPropertyDeclaration(d)) && bare(d.initializer);
    return init && isFn(init) ? [d] : [];
  });

  // ---- class hierarchy ---------------------------------------------------------------------
  const subclasses = new Map(); // class or interface declaration -> those that extend or implement it
  const typeDecls = (type) => ((type?.isTypeParameter?.() ? checker.getBaseConstraintOfType(type) : type)?.getSymbol()?.declarations || []).filter((d) => ts.isClassDeclaration(d) || ts.isInterfaceDeclaration(d));
  const visit = (node, fn) => { fn(node); ts.forEachChild(node, (c) => visit(c, fn)); };
  for (const source of sources) visit(source, (n) => {
    if (!ts.isClassDeclaration(n) && !ts.isInterfaceDeclaration(n)) return;
    for (const clause of n.heritageClauses || []) for (const t of clause.types) {
      for (const d of symbolOf(t.expression)?.declarations || []) {
        if (!subclasses.has(d)) subclasses.set(d, []);
        subclasses.get(d).push(n);
      }
    }
  });
  const below = (decl) => {
    const all = new Set([decl]);
    for (const d of all) for (const sub of subclasses.get(d) || []) all.add(sub);
    return all;
  };
  const memberOf = (cls, name) => cls.members?.find((m) => m.name && m.name.getText() === name && isFn(m) && m.body);

  // ---- value flow --------------------------------------------------------------------------
  const values = new Map(); // ts symbol, or function node (for what it returns) -> functions it may hold
  const flows = []; // [destination, expression or symbol]
  let changed = false;
  const addValues = (dest, found) => {
    if (!dest || !found.size) return;
    let set = values.get(dest);
    if (!set) values.set(dest, (set = new Set()));
    for (const f of found) if (set.size < MAX_VALUES && !set.has(f)) { set.add(f); changed = true; }
  };
  const holds = (sym) => new Set([...declared(sym), ...(values.get(sym) || [])]);
  const union = (...sets) => new Set(sets.flatMap((s) => [...s]));
  const NONE = new Set();
  function evaluate(expr, depth = 0) {
    const e = bare(expr);
    if (!e || depth > 6) return NONE;
    if (isFn(e)) return new Set([nameOfFn(e)]);
    if (ts.isIdentifier(e)) return holds(ts.isShorthandPropertyAssignment(e.parent) ? checker.getShorthandAssignmentValueSymbol(e.parent) : symbolOf(e));
    if (ts.isPropertyAccessExpression(e)) return holds(symbolOf(e.name));
    if (ts.isElementAccessExpression(e)) return evaluate(e.expression, depth + 1);
    // a table of functions, however nested: any entry may be any of them
    if (ts.isArrayLiteralExpression(e)) return union(...e.elements.map((x) => evaluate(x, depth + 1)));
    if (ts.isConditionalExpression(e)) return union(evaluate(e.whenTrue, depth + 1), evaluate(e.whenFalse, depth + 1));
    if (ts.isBinaryExpression(e)) return union(evaluate(e.left, depth + 1), evaluate(e.right, depth + 1));
    if (ts.isCallExpression(e)) return union(...resolve(e.expression).targets.map((t) => values.get(t) || NONE));
    return NONE;
  }

  // ---- what a call can run -----------------------------------------------------------------
  function resolve(expression) {
    const e = bare(expression);
    if (e.kind === ts.SyntaxKind.SuperKeyword) return { targets: typeDecls(checker.getTypeAtLocation(e)), how: 'call' };
    const name = ts.isPropertyAccessExpression(e) ? e.name : ts.isIdentifier(e) ? e : null;
    const sym = name && symbolOf(name);
    if (sym && ts.isPropertyAccessExpression(e)) {
      const members = (sym.declarations || []).filter((d) => (ts.isMethodDeclaration(d) || ts.isMethodSignature(d)) && (ts.isClassDeclaration(d.parent) || ts.isInterfaceDeclaration(d.parent)));
      if (members.length) {
        const receiver = bare(e.expression);
        const own = members.filter((d) => d.body);
        if (receiver.kind === ts.SyntaxKind.SuperKeyword) return { targets: own, how: 'call' };
        // only subclasses of what the receiver can be
        const roots = typeDecls(checker.getTypeAtLocation(receiver));
        const targets = new Set(own);
        for (const root of roots.length ? roots : members.map((d) => d.parent)) {
          for (const cls of below(root)) { const m = memberOf(cls, name.text); if (m) targets.add(m); }
        }
        // an abstract or interface method is linked too: it is what the call names
        return { targets: [...targets], how: targets.size > own.length ? 'override' : 'call', declarations: members.filter((d) => !d.body) };
      }
    }
    const direct = declared(sym);
    if (direct.length) return { targets: direct, how: 'call' };
    return { targets: [...evaluate(e)], how: 'value' };
  }

  // ---- collect flows and call sites --------------------------------------------------------
  const calls = []; // { node, callee, args }
  const reads = []; // getters and setters
  const throwsAt = [];
  const byName = new Map(); // exported cloud function name -> its declarations
  const named = []; // [call site, name]: httpsCallable(functions, 'name')
  const property = (type, name) => type?.getProperty?.(name);
  for (const source of sources) visit(source, (n) => {
    if (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isParameter(n)) {
      if (n.initializer && ts.isIdentifier(n.name)) flows.push([symbolOf(n.name), n.initializer]);
    }
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      const init = bare(n.initializer);
      if (init && ts.isCallExpression(init) && /(^|\.)on(Call|Request)\w*$/.test(init.expression.getText())) byName.set(n.name.text, [...(byName.get(n.name.text) || []), n]);
    }
    if (ts.isCallExpression(n) && /(^|\.)httpsCallable$/.test(n.expression.getText()) && n.arguments[1] && ts.isStringLiteralLike(n.arguments[1])) named.push([n, n.arguments[1].text]);
    if (ts.isVariableDeclaration(n) && !ts.isIdentifier(n.name)) {
      const from = ts.isForOfStatement(n.parent?.parent) ? n.parent.parent.expression : n.initializer;
      if (from) visit(n.name, (b) => { if (ts.isBindingElement(b) && ts.isIdentifier(b.name)) flows.push([symbolOf(b.name), from]); });
    }
    if (ts.isParameter(n) && ts.isObjectBindingPattern(n.name)) {
      const type = checker.getTypeAtLocation(n);
      for (const b of n.name.elements) if (ts.isIdentifier(b.name)) flows.push([symbolOf(b.name), property(type, (b.propertyName || b.name).getText())]);
    }
    if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) {
      const value = ts.isPropertyAssignment(n) ? n.initializer : n.name;
      flows.push([symbolOf(n.name), value]);
      // an object written for a typed slot also fills that type's property
      const slot = property(checker.getContextualType(n.parent), n.name.getText());
      if (slot) flows.push([slot, value]);
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = bare(n.left), name = ts.isPropertyAccessExpression(left) ? left.name : ts.isIdentifier(left) ? left : null;
      if (name) flows.push([symbolOf(name), n.right]);
    }
    if (ts.isReturnStatement(n) && n.expression) { const fn = ts.findAncestor(n, isFn); if (fn) flows.push([nameOfFn(fn), n.expression]); }
    if (ts.isArrowFunction(n) && !ts.isBlock(n.body)) flows.push([nameOfFn(n), n.body]);
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) calls.push({ node: n, callee: n.expression, args: [...(n.arguments || [])] });
    if (ts.isDecorator(n) && !ts.isCallExpression(n.expression)) calls.push({ node: n, callee: n.expression, args: [] });
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      if (!/^[a-z]/.test(n.tagName.getText())) calls.push({ node: n, callee: n.tagName, args: [] });
      const props = checker.getContextualType(n.attributes);
      for (const a of n.attributes.properties) if (ts.isJsxAttribute(a) && a.initializer && ts.isJsxExpression(a.initializer) && a.initializer.expression) {
        const value = a.initializer.expression, prop = property(props, a.name.getText());
        if (prop) flows.push([prop, value]);
        // handed to a plain element or to library code: whoever holds it will call it
        if (!prop || (prop.declarations || []).every((d) => !fileIndex.has(d.getSourceFile().fileName))) calls.push({ node: a, callee: null, args: [value] });
      }
    }
    if (ts.isPropertyAccessExpression(n)) reads.push(n);
    if (ts.isThrowStatement(n)) throwsAt.push(n);
  });

  for (let round = 0; round < ROUNDS; round++) {
    changed = false;
    for (const [dest, from] of flows) if (dest && from) addValues(dest, 'kind' in from ? evaluate(from) : holds(from));
    for (const c of calls) {
      if (!c.callee || !c.args.length) continue;
      for (const t of resolve(c.callee).targets) {
        const fn = isFn(t) ? t : bare(t.initializer);
        if (!fn?.parameters) continue;
        c.args.forEach((arg, i) => { const p = fn.parameters[i]; if (p && ts.isIdentifier(p.name)) addValues(symbolOf(p.name), evaluate(arg)); });
      }
    }
    if (!changed) break;
  }

  // ---- edges -------------------------------------------------------------------------------
  const out = new Map(), into = new Map(); // symbol -> Map(symbol -> edge)
  const self = new Map();
  const add = (node, target, how, sure) => {
    const from = owner(node), to = symOf(target);
    if (from === undefined || to === undefined) return;
    if (from === to) { self.set(from, (self.get(from) || 0) + 1); return; }
    const source = node.getSourceFile(), line = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
    let edge = out.get(from)?.get(to);
    if (!edge) {
      edge = { n: 0, lines: new Set(), how, sure: false };
      if (!out.has(from)) out.set(from, new Map());
      if (!into.has(to)) into.set(to, new Map());
      out.get(from).set(to, edge); into.get(to).set(from, edge);
    }
    edge.n++; edge.lines.add(line);
    if (sure) { edge.sure = true; edge.how = how; }
  };
  for (const c of calls) {
    const found = c.callee ? resolve(c.callee) : null;
    for (const t of found?.targets || []) add(c.node, t, found.how, found.targets.length === 1 && found.how === 'call');
    for (const d of found?.declarations || []) add(c.node, d, 'call', true);
    // a function handed to code outside the project (map, useEffect, then) is run by it
    if (!found?.targets.length) for (const arg of c.args) if (!isFn(bare(arg))) for (const t of evaluate(arg)) add(arg, t, 'callback', false);
  }
  for (const [node, name] of named) for (const d of byName.get(name) || []) add(node, d, 'name', false);
  for (const n of reads) {
    const accessors = (symbolOf(n.name)?.declarations || []).filter((d) => ts.isGetAccessorDeclaration(d) || ts.isSetAccessorDeclaration(d));
    const written = ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    for (const d of accessors) if (ts.isSetAccessorDeclaration(d) === written) add(n, d, 'call', true);
  }

  // ---- where it can stop -------------------------------------------------------------------
  const stops = new Map(); // symbol -> [{ fi, line, when, what }]
  for (const n of throwsAt) {
    const source = n.getSourceFile(), at = source.getLineAndCharacterOfPosition(n.getStart(source));
    const when = [];
    for (let c = n; c.parent && !isFn(c); c = c.parent) {
      const p = c.parent;
      if (ts.isIfStatement(p) && c !== p.expression) when.unshift(c === p.thenStatement ? short(p.expression.getText()) : `not (${short(p.expression.getText())})`);
      else if (ts.isCatchClause(p)) when.unshift('something failed');
      else if (ts.isCaseClause(c)) when.unshift(`case ${short(c.expression.getText(), 40)}`);
      else if (ts.isDefaultClause(c)) when.unshift('no case matched');
    }
    const s = owner(n);
    if (!stops.has(s)) stops.set(s, []);
    stops.get(s).push({ fi: fileIndex.get(source.fileName), line: at.line, when: when.join(' and '), what: short(n.expression.getText().replace(/^new /, ''), 70) });
  }

  // ---- what a class hands to the classes it extends ----------------------------------------
  // A guard in a base class often depends on what the subclass passed up through super().
  const setups = new Map(); // class symbol -> [{ name, args }], nearest class first
  for (const source of sources) visit(source, (cls) => {
    if (!ts.isClassDeclaration(cls) || symOf(cls) === undefined) return;
    const chain = [], seen = new Set();
    for (let c = cls; c && !seen.has(c);) {
      seen.add(c);
      const ctor = c.members.find((m) => ts.isConstructorDeclaration(m) && m.body);
      if (ctor) visit(ctor.body, (n) => {
        if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.SuperKeyword && n.arguments.length) chain.push({ name: c.name?.text || 'class', args: short(n.arguments.map((a) => a.getText()).join(', '), 260) });
      });
      const base = c.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
      c = base && symbolOf(base.expression)?.declarations?.find(ts.isClassDeclaration);
    }
    if (chain.length) setups.set(symOf(cls), chain);
  });

  // ---- what extends or implements what -----------------------------------------------------
  const subtypes = new Map();
  for (const [base, subs] of subclasses) {
    const s = symOf(base);
    if (s !== undefined) subtypes.set(s, subs.map(symOf).filter((x) => x !== undefined));
  }

  const list = (m, id) => [...(m.get(id) || [])].map(([other, e]) => [other, e.n, [...e.lines].slice(0, 8), e.sure ? '' : e.how]);
  return {
    /** callers and callees of a symbol: [other, count, lines in the caller, '' when certain or else how it could happen] */
    query: (si) => ({ callers: list(into, si), callees: list(out, si), self: self.get(si) || 0, stops: stops.get(si) || [], supported: true, ms: 0 }),
    subtypes: (si) => subtypes.get(si) || [],
    stops: () => Object.fromEntries(stops),
    setup: (si) => setups.get(si) || [],
    edges: () => [...out].flatMap(([from, m]) => [...m].map(([to, e]) => [from, to, e.n, [...e.lines].slice(0, 8), e.sure ? '' : e.how])),
  };
}
