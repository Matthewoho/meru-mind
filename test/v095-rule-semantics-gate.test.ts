import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalMindSurface,
  RULE_SUBTYPE_METHODOLOGY,
  classifyRulesForViewer,
  collectObjectScopedRules,
  collectWallRules,
  createMindEngine,
  createVisibilityHelpers,
  evaluateCardObjectFreshness,
  formatBehaviorBadge,
  getRuleGuidanceKind,
  hasActiveRulesOnObjectHierarchy,
  isBindingRule,
  isMethodologyRule,
  isRecordUnfiledRelativeToVisibleObjects,
  isRuleAsset,
  resolveAccessScope,
  restoreWritablePermissions,
  runRealmDoctor,
  type Actor,
  type MindEngine,
} from "../src/index.js";
import { buildGeneratedUiShellTs } from "../scripts/generate-ui-assets.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SRC_DIR = path.join(REPO_ROOT, "src");

const VALID_METHODOLOGY_BODY = [
  "## When to use",
  "When executing this repeatable workflow.",
  "## Steps",
  "1. Check inputs and run verification.",
  "## Definition of Done",
  "Verified outcome recorded cleanly.",
  "## Controlled Entry",
  "Use controlled runner only.",
].join("\n");

const AST_EQUALITY_OPS = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

function getEnclosingFunctionName(node: ts.Node, sf: ts.SourceFile): string {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      (ts.isFunctionDeclaration(cur) || ts.isMethodDeclaration(cur)) &&
      cur.name
    ) {
      return cur.name.getText(sf);
    }
    if (
      ts.isVariableDeclaration(cur) &&
      ts.isIdentifier(cur.name) &&
      cur.initializer &&
      (ts.isArrowFunction(cur.initializer) ||
        ts.isFunctionExpression(cur.initializer))
    ) {
      return cur.name.text;
    }
    cur = cur.parent;
  }
  return "<top-level>";
}

function getEnclosingFunctionNameAtPos(sf: ts.SourceFile, pos: number): string {
  let found = "<top-level>";
  const visit = (n: ts.Node) => {
    if (pos < n.getFullStart() || pos > n.getEnd()) return;
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) {
      found = n.name.getText(sf);
    } else if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      (ts.isArrowFunction(n.initializer) ||
        ts.isFunctionExpression(n.initializer))
    ) {
      found = n.name.text;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

const ALLOWED_RULE_AST_CONTEXTS = new Set([
  "src/rule-semantics.ts::isRuleAsset",
  "src/ui/shell/app.js::isRuleAsset",
  "src/ui/shell/app.js::kindMeta",
  "src/ui/shell/app.js::pulseRecordKindLabel",
  "src/engine/ledger.ts::isAllowedSupersedeKind",
  "src/engine/surface-write.ts::writeEverydayConclusion",
  "src/server/ui-assets.ts::<top-level>",
]);

const ALLOWED_NON_RECORD_RULE_IDENTIFIERS = new Set([
  "assetKind",
  "behaviorClass",
  "cmd",
  "command",
  "effectiveCmd",
]);

const ALLOWED_METHODOLOGY_AST_CONTEXTS = new Set([
  "src/rule-semantics.ts::isBindingRule",
  "src/rule-semantics.ts::isMethodologyRule",
  "src/rule-semantics.ts::extKindToRuleSubtype",
  "src/ui/shell/app.js::isBindingRule",
  "src/ui/shell/app.js::isMethodologyRule",
  "src/ui/shell/app.js::kindMeta",
  "src/ui/shell/app.js::renderRealmGovernanceBody",
  "src/ui/shell/app.js::buildRulesListEl",
  "src/ui/shell/app.js::buildRulesSection",
  "src/ui/shell/app.js::renderSectionTab",
  "src/ui/shell/app.js::renderObjectGovernanceBody",
  "src/ui/shell/app.js::renderObjectRulesPanel",
]);

function unwrapAstExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
    } else if (
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isSatisfiesExpression(cur)
    ) {
      cur = cur.expression;
    } else {
      break;
    }
  }
  return cur;
}

type RuleConstantClass = "rule" | "methodology";
type ScopeBinding = "unset" | RuleConstantClass | "mixed";

function joinScopeBinding(
  prev: ScopeBinding | undefined,
  next: ScopeBinding,
): ScopeBinding {
  if (prev === undefined || prev === "unset") return next;
  if (next === "unset" || prev === next) return prev;
  return "mixed";
}

function isFunctionLikeScopeNode(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function isVarDeclaration(decl: ts.VariableDeclaration): boolean {
  return (
    ts.isVariableDeclarationList(decl.parent) &&
    (decl.parent.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0
  );
}

function isLexicalScopeNode(node: ts.Node): boolean {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseBlock(node) ||
    isFunctionLikeScopeNode(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node)
  );
}

function extractDestructuredMethodologyTargets(
  objLit: ts.ObjectLiteralExpression,
  out: string[],
): void {
  for (const prop of objLit.properties) {
    if (ts.isShorthandPropertyAssignment(prop)) {
      if (prop.name.text === "RULE_SUBTYPE_METHODOLOGY") {
        out.push(prop.name.text);
      }
      continue;
    }
    if (ts.isPropertyAssignment(prop)) {
      const propName = ts.isIdentifier(prop.name)
        ? prop.name.text
        : ts.isStringLiteralLike(prop.name)
          ? prop.name.text
          : ts.isComputedPropertyName(prop.name) &&
              ts.isStringLiteralLike(unwrapAstExpr(prop.name.expression))
            ? (unwrapAstExpr(prop.name.expression) as ts.StringLiteralLike).text
            : null;
      let targetExpr = unwrapAstExpr(prop.initializer);
      if (
        ts.isBinaryExpression(targetExpr) &&
        targetExpr.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        targetExpr = unwrapAstExpr(targetExpr.left);
      }
      if (
        propName === "RULE_SUBTYPE_METHODOLOGY" &&
        ts.isIdentifier(targetExpr)
      ) {
        out.push(targetExpr.text);
      } else if (ts.isObjectLiteralExpression(targetExpr)) {
        extractDestructuredMethodologyTargets(targetExpr, out);
      }
    }
  }
}

function scanAstRuleViolations(
  rel: string,
  srcText: string,
): { ruleViolations: string[]; methodologyViolations: string[] } {
  const sf = ts.createSourceFile(
    rel,
    srcText,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".js") ? ts.ScriptKind.JS : ts.ScriptKind.TS,
  );
  const ruleViolations: string[] = [];
  const methodologyViolations: string[] = [];

  const scopeStack: Array<{
    bindings: Map<string, ScopeBinding>;
    isVarScope: boolean;
    decls: ts.VariableDeclaration[];
  }> = [];

  const lookupBinding = (
    name: string,
    maxScopeIdx: number = scopeStack.length - 1,
  ): ScopeBinding | undefined => {
    for (let i = maxScopeIdx; i >= 0; i -= 1) {
      const val = scopeStack[i]!.bindings.get(name);
      if (val !== undefined) return val;
    }
    return undefined;
  };

  const findOwningScopeForWrite = (
    name: string,
  ): Map<string, ScopeBinding> => {
    for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
      if (scopeStack[i]!.bindings.has(name)) {
        return scopeStack[i]!.bindings;
      }
    }
    return scopeStack[scopeStack.length - 1]!.bindings;
  };

  const getEnclosingVarScopeIdx = (
    fromIdx: number = scopeStack.length - 1,
  ): number => {
    for (let i = fromIdx; i >= 0; i -= 1) {
      if (scopeStack[i]!.isVarScope) {
        return i;
      }
    }
    return 0;
  };

  const joinIntoScope = (
    scope: Map<string, ScopeBinding>,
    name: string,
    val: ScopeBinding,
  ): boolean => {
    const prev = scope.get(name);
    const next = joinScopeBinding(prev, val);
    if (prev !== next) {
      scope.set(name, next);
      return true;
    }
    return false;
  };

  const classifyRuleConstantExpr = (
    expr: ts.Expression,
  ): { target: RuleConstantClass; isLiteral: boolean } | null => {
    const inner = unwrapAstExpr(expr);
    if (ts.isStringLiteralLike(inner)) {
      if (inner.text === "rule") return { target: "rule", isLiteral: true };
      if (inner.text === "methodology") {
        return { target: "methodology", isLiteral: true };
      }
      return null;
    }
    if (ts.isIdentifier(inner)) {
      const alias = lookupBinding(inner.text);
      return alias === "rule" || alias === "methodology"
        ? { target: alias, isLiteral: false }
        : null;
    }
    if (ts.isPropertyAccessExpression(inner)) {
      if (inner.name.text === "RULE_SUBTYPE_METHODOLOGY") {
        return { target: "methodology", isLiteral: false };
      }
      return null;
    }
    return null;
  };

  const evalExprForLattice = (
    expr: ts.Expression,
    maxScopeIdx: number = scopeStack.length - 1,
  ): ScopeBinding => {
    const inner = unwrapAstExpr(expr);
    if (ts.isStringLiteralLike(inner)) {
      if (inner.text === "rule") return "rule";
      if (inner.text === "methodology") return "methodology";
      return "mixed";
    }
    if (ts.isIdentifier(inner)) {
      const b = lookupBinding(inner.text, maxScopeIdx);
      if (b === "unset") return "unset";
      if (b === "rule" || b === "methodology") return b;
      return "mixed";
    }
    if (ts.isPropertyAccessExpression(inner)) {
      return inner.name.text === "RULE_SUBTYPE_METHODOLOGY"
        ? "methodology"
        : "mixed";
    }
    return "mixed";
  };

  const predeclarePatternNames = (
    name: ts.BindingName,
    scope: Map<string, ScopeBinding>,
  ): void => {
    if (ts.isIdentifier(name)) {
      if (!scope.has(name.text)) {
        scope.set(name.text, "unset");
      }
      return;
    }
    if (ts.isObjectBindingPattern(name)) {
      for (const el of name.elements) {
        predeclarePatternNames(el.name, scope);
      }
      return;
    }
    if (ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) {
        if (ts.isBindingElement(el)) {
          predeclarePatternNames(el.name, scope);
        }
      }
    }
  };

  const bindPatternIntoScope = (
    name: ts.BindingName,
    scope: Map<string, ScopeBinding>,
  ): boolean => {
    if (ts.isIdentifier(name)) {
      return joinIntoScope(scope, name.text, "mixed");
    }
    let changed = false;
    if (ts.isObjectBindingPattern(name)) {
      for (const el of name.elements) {
        const propName =
          el.propertyName && ts.isIdentifier(el.propertyName)
            ? el.propertyName.text
            : el.propertyName && ts.isStringLiteralLike(el.propertyName)
              ? el.propertyName.text
              : ts.isIdentifier(el.name)
                ? el.name.text
                : null;
        if (
          propName === "RULE_SUBTYPE_METHODOLOGY" &&
          ts.isIdentifier(el.name)
        ) {
          if (joinIntoScope(scope, el.name.text, "methodology")) {
            changed = true;
          }
        } else if (bindPatternIntoScope(el.name, scope)) {
          changed = true;
        }
      }
      return changed;
    }
    if (ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) {
        if (ts.isBindingElement(el) && bindPatternIntoScope(el.name, scope)) {
          changed = true;
        }
      }
    }
    return changed;
  };

  const collectHoistedVarDecls = (
    stmts: readonly ts.Statement[],
    outDecls: ts.VariableDeclaration[],
  ): void => {
    const walk = (node: ts.Node) => {
      if (isFunctionLikeScopeNode(node) || ts.isModuleBlock(node)) {
        return;
      }
      if (ts.isVariableDeclaration(node) && isVarDeclaration(node)) {
        outDecls.push(node);
        return;
      }
      ts.forEachChild(node, walk);
    };
    for (const stmt of stmts) {
      walk(stmt);
    }
  };

  const collectDirectDeclsInStatements = (
    stmts: readonly ts.Statement[],
    outDecls: ts.VariableDeclaration[],
    scope: Map<string, ScopeBinding>,
  ): void => {
    const walkStmt = (node: ts.Node) => {
      if (isLexicalScopeNode(node)) {
        // FunctionDeclaration name belongs to the enclosing scope (body has its own scope)
        if (ts.isFunctionDeclaration(node) && node.name) {
          joinIntoScope(scope, node.name.text, "mixed");
        }
        return;
      }
      if (ts.isClassDeclaration(node) && node.name) {
        joinIntoScope(scope, node.name.text, "mixed");
        return;
      }
      if (ts.isVariableDeclaration(node)) {
        outDecls.push(node);
        return;
      }
      ts.forEachChild(node, walkStmt);
    };
    for (const stmt of stmts) {
      walkStmt(stmt);
    }
  };

  const propagateScopeRange = (startIdx: number, endIdx: number): void => {
    let changed = true;
    while (changed) {
      changed = false;
      for (let idx = startIdx; idx <= endIdx; idx += 1) {
        const frame = scopeStack[idx]!;
        const varScopeIdx = getEnclosingVarScopeIdx(idx);
        for (const decl of frame.decls) {
          if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
          const targetIdx = isVarDeclaration(decl) ? varScopeIdx : idx;
          const val = evalExprForLattice(decl.initializer, idx);
          if (
            joinIntoScope(scopeStack[targetIdx]!.bindings, decl.name.text, val)
          ) {
            changed = true;
          }
        }
      }
    }
  };

  const resolveScopeVarDecls = (
    decls: ts.VariableDeclaration[],
    scopeIdx: number,
  ): void => {
    scopeStack[scopeIdx]!.decls = decls;
    const varScopeIdx = getEnclosingVarScopeIdx(scopeIdx);
    const targetIdxFor = (decl: ts.VariableDeclaration) =>
      isVarDeclaration(decl) ? varScopeIdx : scopeIdx;

    // 1. Pre-declare all identifiers in their owning scope (enclosing var-scope for `var`,
    //    current lexical scope for `let`/`const`) as "unset" so local declarations shadow outer constants.
    for (const decl of decls) {
      predeclarePatternNames(decl.name, scopeStack[targetIdxFor(decl)]!.bindings);
    }
    // 2. Apply destructuring binding patterns monotonically into their owning scope.
    let ancestorChanged = false;
    for (const decl of decls) {
      if (!ts.isIdentifier(decl.name)) {
        const targetIdx = targetIdxFor(decl);
        if (
          bindPatternIntoScope(decl.name, scopeStack[targetIdx]!.bindings) &&
          targetIdx < scopeIdx
        ) {
          ancestorChanged = true;
        }
      }
    }
    // 3. Strictly monotonic fixpoint propagation on lattice unset -> {rule|methodology} -> mixed.
    //    Initializers always evaluate in their declaring lexical scope (`scopeIdx`), while `var`
    //    declarations hoist their resulting lattice binding into `varScopeIdx`.
    let changed = true;
    while (changed) {
      changed = false;
      for (const decl of decls) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const name = decl.name.text;
        const targetIdx = targetIdxFor(decl);
        const val = evalExprForLattice(decl.initializer, scopeIdx);
        if (joinIntoScope(scopeStack[targetIdx]!.bindings, name, val)) {
          changed = true;
          if (targetIdx < scopeIdx) {
            ancestorChanged = true;
          }
        }
      }
    }
    // 4. If a hoisted `var` in this nested scope updated an enclosing var-scope binding,
    //    re-propagate declarations in enclosing scopes (each evaluated strictly in its own
    //    lexical scope prefix so inner `let`/`const` bindings never leak outward).
    if (ancestorChanged) {
      propagateScopeRange(varScopeIdx, scopeIdx);
    }
  };

  const pushScopeForNode = (node: ts.Node): void => {
    const isFnBodyBlock =
      ts.isBlock(node) &&
      node.parent !== undefined &&
      isFunctionLikeScopeNode(node.parent);
    const isVarScope =
      ts.isSourceFile(node) || ts.isModuleBlock(node) || isFnBodyBlock;
    const scope = new Map<string, ScopeBinding>();
    const scopeIdx = scopeStack.length;
    scopeStack.push({ bindings: scope, isVarScope, decls: [] });

    if (ts.isSourceFile(node)) {
      const hoistedVars: ts.VariableDeclaration[] = [];
      const decls: ts.VariableDeclaration[] = [];
      for (const stmt of node.statements) {
        if (ts.isImportDeclaration(stmt) && stmt.importClause) {
          if (stmt.importClause.name) {
            joinIntoScope(scope, stmt.importClause.name.text, "mixed");
          }
          const nb = stmt.importClause.namedBindings;
          if (nb) {
            if (ts.isNamespaceImport(nb)) {
              joinIntoScope(scope, nb.name.text, "mixed");
            } else if (ts.isNamedImports(nb)) {
              for (const spec of nb.elements) {
                const importedName = (spec.propertyName ?? spec.name).text;
                joinIntoScope(
                  scope,
                  spec.name.text,
                  importedName === "RULE_SUBTYPE_METHODOLOGY"
                    ? "methodology"
                    : "mixed",
                );
              }
            }
          }
        }
      }
      collectHoistedVarDecls(node.statements, hoistedVars);
      for (const hv of hoistedVars) {
        predeclarePatternNames(hv.name, scope);
      }
      collectDirectDeclsInStatements(node.statements, decls, scope);
      const declaredTopLevelNames = new Set<string>();
      const collectNames = (name: ts.BindingName) => {
        if (ts.isIdentifier(name)) {
          declaredTopLevelNames.add(name.text);
        } else if (ts.isObjectBindingPattern(name)) {
          for (const el of name.elements) collectNames(el.name);
        } else if (ts.isArrayBindingPattern(name)) {
          for (const el of name.elements) {
            if (ts.isBindingElement(el)) collectNames(el.name);
          }
        }
      };
      for (const d of hoistedVars) collectNames(d.name);
      for (const d of decls) collectNames(d.name);
      if (
        !scope.has("RULE_SUBTYPE_METHODOLOGY") &&
        !declaredTopLevelNames.has("RULE_SUBTYPE_METHODOLOGY")
      ) {
        scope.set("RULE_SUBTYPE_METHODOLOGY", "methodology");
      }
      resolveScopeVarDecls(decls, scopeIdx);
      return;
    }

    if (isFunctionLikeScopeNode(node)) {
      if (ts.isFunctionExpression(node) && node.name) {
        joinIntoScope(scope, node.name.text, "mixed");
      }
      for (const param of node.parameters) {
        bindPatternIntoScope(param.name, scope);
      }
      return;
    }

    if (ts.isCatchClause(node)) {
      if (node.variableDeclaration) {
        bindPatternIntoScope(node.variableDeclaration.name, scope);
      }
      return;
    }

    if (
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node)
    ) {
      if (node.initializer && ts.isVariableDeclarationList(node.initializer)) {
        const decls = Array.from(node.initializer.declarations);
        if (decls.length > 0) {
          if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
            const varScopeIdx = getEnclosingVarScopeIdx(scopeIdx);
            let ancestorChanged = false;
            for (const decl of decls) {
              const targetIdx = isVarDeclaration(decl) ? varScopeIdx : scopeIdx;
              if (
                bindPatternIntoScope(
                  decl.name,
                  scopeStack[targetIdx]!.bindings,
                ) &&
                targetIdx < scopeIdx
              ) {
                ancestorChanged = true;
              }
            }
            if (ancestorChanged) {
              propagateScopeRange(varScopeIdx, scopeIdx);
            }
          } else {
            resolveScopeVarDecls(decls, scopeIdx);
          }
        }
      }
      return;
    }

    if (ts.isBlock(node) || ts.isModuleBlock(node)) {
      if (isVarScope) {
        const hoistedVars: ts.VariableDeclaration[] = [];
        collectHoistedVarDecls(node.statements, hoistedVars);
        for (const hv of hoistedVars) {
          predeclarePatternNames(hv.name, scope);
        }
      }
      const decls: ts.VariableDeclaration[] = [];
      collectDirectDeclsInStatements(node.statements, decls, scope);
      resolveScopeVarDecls(decls, scopeIdx);
      return;
    }

    if (ts.isCaseBlock(node)) {
      const stmts = node.clauses.flatMap((c) => Array.from(c.statements));
      const decls: ts.VariableDeclaration[] = [];
      collectDirectDeclsInStatements(stmts, decls, scope);
      resolveScopeVarDecls(decls, scopeIdx);
    }
  };

  const visit = (node: ts.Node) => {
    const pushed = isLexicalScopeNode(node);
    if (pushed) {
      pushScopeForNode(node);
    }

    try {
      // Re-evaluate VariableDeclaration initializers in traversal order so sequential updates
      // (such as an earlier block reassignment or hoisted `var`) propagate monotonically to
      // subsequent declarations in the same or enclosing scopes.
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer
      ) {
        const curIdx = scopeStack.length - 1;
        const targetIdx = isVarDeclaration(node)
          ? getEnclosingVarScopeIdx(curIdx)
          : curIdx;
        const val = evalExprForLattice(node.initializer, curIdx);
        if (joinIntoScope(scopeStack[targetIdx]!.bindings, node.name.text, val)) {
          if (targetIdx < curIdx) {
            propagateScopeRange(targetIdx, curIdx);
          }
        }
      }

      // Track standalone destructuring assignments such as `({ RULE_SUBTYPE_METHODOLOGY: M } = S)`
      // and plain reassignments such as `M = RULE_SUBTYPE_METHODOLOGY` / `R = "rule"`.
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        const lhs = unwrapAstExpr(node.left);
        if (ts.isObjectLiteralExpression(lhs)) {
          const targets: string[] = [];
          extractDestructuredMethodologyTargets(lhs, targets);
          for (const targetName of targets) {
            const owner = findOwningScopeForWrite(targetName);
            owner.set(targetName, "methodology");
          }
        } else if (ts.isIdentifier(lhs)) {
          const rhsHit = classifyRuleConstantExpr(node.right);
          const owner = findOwningScopeForWrite(lhs.text);
          owner.set(lhs.text, rhsHit ? rhsHit.target : "mixed");
        }
      }

      if (
        ts.isBinaryExpression(node) &&
        AST_EQUALITY_OPS.has(node.operatorToken.kind)
      ) {
        const leftHit = classifyRuleConstantExpr(node.left);
        const rightHit = classifyRuleConstantExpr(node.right);
        const ctxKey = `${rel}::${getEnclosingFunctionName(node, sf)}`;

        const ruleHit =
          leftHit?.target === "rule"
            ? { hit: leftHit, otherExpr: node.right }
            : rightHit?.target === "rule"
              ? { hit: rightHit, otherExpr: node.left }
              : null;
        if (ruleHit) {
          const otherInner = unwrapAstExpr(ruleHit.otherExpr);
          const otherIdent = ts.isIdentifier(otherInner)
            ? otherInner.text
            : ts.isPropertyAccessExpression(otherInner)
              ? otherInner.name.text
              : null;
          const isExplicitNonRecordIdent =
            otherIdent !== null &&
            ALLOWED_NON_RECORD_RULE_IDENTIFIERS.has(otherIdent);
          if (
            !ALLOWED_RULE_AST_CONTEXTS.has(ctxKey) &&
            !isExplicitNonRecordIdent
          ) {
            const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            ruleViolations.push(`${ctxKey}:${lc.line + 1}: ${node.getText(sf)}`);
          }
        }

        const methHit =
          leftHit?.target === "methodology"
            ? { hit: leftHit, otherExpr: node.right }
            : rightHit?.target === "methodology"
              ? { hit: rightHit, otherExpr: node.left }
              : null;
        if (methHit) {
          const otherText = methHit.otherExpr.getText(sf);
          const isRogueExtKindMethodology =
            methHit.hit.isLiteral || /\bextKind\b/.test(otherText);
          if (
            isRogueExtKindMethodology &&
            !ALLOWED_METHODOLOGY_AST_CONTEXTS.has(ctxKey)
          ) {
            const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            methodologyViolations.push(
              `${ctxKey}:${lc.line + 1}: ${node.getText(sf)}`,
            );
          }
        }
      }

      // Also inspect SwitchStatement case clauses matching "rule", "methodology",
      // RULE_SUBTYPE_METHODOLOGY, renamed imports, or any lexically-scoped alias constant!
      if (ts.isCaseClause(node)) {
        const hit = classifyRuleConstantExpr(node.expression);
        if (hit) {
          const ctxKey = `${rel}::${getEnclosingFunctionName(node, sf)}`;
          if (hit.target === "rule" && !ALLOWED_RULE_AST_CONTEXTS.has(ctxKey)) {
            const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            ruleViolations.push(
              `${ctxKey}:${lc.line + 1}: case ${node.expression.getText(sf)}`,
            );
          }
          if (
            hit.target === "methodology" &&
            !ALLOWED_METHODOLOGY_AST_CONTEXTS.has(ctxKey)
          ) {
            const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            methodologyViolations.push(
              `${ctxKey}:${lc.line + 1}: case ${node.expression.getText(sf)}`,
            );
          }
        }
      }

      ts.forEachChild(node, visit);
    } finally {
      if (pushed) {
        scopeStack.pop();
      }
    }
  };

  visit(sf);
  return { ruleViolations, methodologyViolations };
}

function scanSqlAndKindRuleMatches(rel: string, srcText: string): {
  kindsRule: Record<string, number>;
  sqlEq: Record<string, number>;
  sqlIn: Record<string, number>;
  sqlNotIn: Record<string, number>;
} {
  const KINDS_RULE_RE = /\b(?:recordK|k)inds\s*:\s*\[[^\]]*["']rule["'][^\]]*\]/g;
  const SQL_KIND_EQ_RULE_RE = /\b(?:\w+\.)?kind\s*=\s*'rule'/gi;
  const SQL_KIND_IN_RULE_RE = /\b(?:\w+\.)?kind\s+IN\s*\([^)]*'rule'[^)]*\)/gi;
  const SQL_KIND_NOT_IN_RULE_RE =
    /\b(?:\w+\.)?kind\s+NOT\s+IN\s*\([^)]*'rule'[^)]*\)/gi;

  const sf = ts.createSourceFile(
    rel,
    srcText,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".js") ? ts.ScriptKind.JS : ts.ScriptKind.TS,
  );
  const code = stripJsComments(srcText);

  const kindsRule: Record<string, number> = {};
  const sqlEq: Record<string, number> = {};
  const sqlIn: Record<string, number> = {};
  const sqlNotIn: Record<string, number> = {};

  const record = (bucket: Record<string, number>, idx: number) => {
    const key = `${rel}::${getEnclosingFunctionNameAtPos(sf, idx)}`;
    bucket[key] = (bucket[key] ?? 0) + 1;
  };

  for (const m of code.matchAll(KINDS_RULE_RE)) record(kindsRule, m.index ?? 0);
  for (const m of code.matchAll(SQL_KIND_EQ_RULE_RE)) record(sqlEq, m.index ?? 0);
  for (const m of code.matchAll(SQL_KIND_IN_RULE_RE)) record(sqlIn, m.index ?? 0);
  for (const m of code.matchAll(SQL_KIND_NOT_IN_RULE_RE))
    record(sqlNotIn, m.index ?? 0);

  return { kindsRule, sqlEq, sqlIn, sqlNotIn };
}

const tempDirs: string[] = [];
const openEngines: MindEngine[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function relFromRepo(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join("/");
}

function getProductionSourceFiles(): string[] {
  const tsFiles = walkFiles(SRC_DIR)
    .filter((f) => f.endsWith(".ts"))
    .filter((f) => relFromRepo(f) !== "src/server/ui-shell.generated.ts")
    .sort();
  const appJs = path.join(SRC_DIR, "ui", "shell", "app.js");
  return [...tsFiles, appJs];
}

function stripJsComments(source: string): string {
  // Preserve line breaks while removing line/block comments using TypeScript scanner
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    source,
  );
  let out = "";
  let pos = 0;
  let tok = scanner.scan();
  while (tok !== ts.SyntaxKind.EndOfFileToken) {
    const start = scanner.getTokenPos();
    const end = scanner.getTextPos();
    if (
      tok === ts.SyntaxKind.SingleLineCommentTrivia ||
      tok === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      out += source.slice(pos, start);
      out += source.slice(start, end).replace(/[^\n]/g, " ");
      pos = end;
    }
    tok = scanner.scan();
  }
  out += source.slice(pos);
  return out;
}

function extractAppJsRulePredicates(): {
  RULE_SUBTYPE_METHODOLOGY: string;
  isRuleAsset: (rec: unknown) => boolean;
  isBindingRule: (rec: unknown) => boolean;
  isMethodologyRule: (rec: unknown) => boolean;
} {
  const appJsPath = path.join(SRC_DIR, "ui", "shell", "app.js");
  const srcText = fs.readFileSync(appJsPath, "utf8");
  const sf = ts.createSourceFile(
    appJsPath,
    srcText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const snippets: string[] = [];
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const names = stmt.declarationList.declarations
        .map((d) => (ts.isIdentifier(d.name) ? d.name.text : ""))
        .filter(Boolean);
      if (names.includes("RULE_SUBTYPE_METHODOLOGY")) {
        snippets.push(stmt.getText(sf));
      }
    } else if (
      ts.isFunctionDeclaration(stmt) &&
      stmt.name &&
      (stmt.name.text === "isRuleAsset" ||
        stmt.name.text === "isBindingRule" ||
        stmt.name.text === "isMethodologyRule")
    ) {
      snippets.push(stmt.getText(sf));
    }
  }
  expect(snippets.length).toBe(4);
  const sandbox: Record<string, unknown> = {};
  vm.runInNewContext(
    `${snippets.join("\n")}\n__out = { RULE_SUBTYPE_METHODOLOGY, isRuleAsset, isBindingRule, isMethodologyRule };`,
    sandbox,
  );
  return sandbox.__out as {
    RULE_SUBTYPE_METHODOLOGY: string;
    isRuleAsset: (rec: unknown) => boolean;
    isBindingRule: (rec: unknown) => boolean;
    isMethodologyRule: (rec: unknown) => boolean;
  };
}

afterEach(async () => {
  while (openEngines.length > 0) {
    await openEngines.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    restoreWritablePermissions(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.9.5 Slice 1a — Dual-Predicate Refactor & Static Anti-Leak Gate", () => {
  it("Gate 1a: bans bare kind === 'rule' / kind !== 'rule' (forward & reversed) outside strict allowlist", () => {
    const FORWARD_RE = /(?<![aA]sset)[kK]ind\s*[!=]==?\s*["']rule["']/g;
    const REVERSED_RE =
      /["']rule["']\s*[!=]==?\s*(?![aA]sset[kK]ind\b)[\w.?\]]*[kK]ind\b/g;

    const EXACT_ALLOWLIST: Record<string, number> = {
      "src/rule-semantics.ts": 1, // canonical isRuleAsset definition
      "src/ui/shell/app.js": 1, // browser mirror isRuleAsset definition
      "src/engine/ledger.ts": 2, // isAllowedSupersedeKind coarse kind check
      "src/engine/surface-write.ts": 1, // raw CLI input kind validation before record construction
      "src/server/ui-assets.ts": 1, // fallback minimal UI rawKind styling
    };

    const found: Record<string, string[]> = {};
    for (const file of getProductionSourceFiles()) {
      const rel = relFromRepo(file);
      const code = stripJsComments(fs.readFileSync(file, "utf8"));
      const matches = [
        ...Array.from(code.matchAll(FORWARD_RE), (m) => m[0]),
        ...Array.from(code.matchAll(REVERSED_RE), (m) => m[0]),
      ];
      if (matches.length > 0) {
        found[rel] = matches;
      }
    }

    expect(Object.keys(found).sort()).toEqual(
      Object.keys(EXACT_ALLOWLIST).sort(),
    );
    for (const [rel, expectedCount] of Object.entries(EXACT_ALLOWLIST)) {
      expect(found[rel]?.length ?? 0, `unexpected match count in ${rel}: ${JSON.stringify(found[rel])}`).toBe(
        expectedCount,
      );
    }
  });

  it("Gate 1b: TypeScript AST scan catches BinaryExpression, SwitchStatement case, and rogue extKind comparisons to 'rule' / 'methodology' outside exact function allowlists", () => {
    const ruleViolations: string[] = [];
    const methodologyViolations: string[] = [];

    for (const file of getProductionSourceFiles()) {
      const rel = relFromRepo(file);
      const srcText = fs.readFileSync(file, "utf8");
      const res = scanAstRuleViolations(rel, srcText);
      ruleViolations.push(...res.ruleViolations);
      methodologyViolations.push(...res.methodologyViolations);
    }

    expect(ruleViolations).toEqual([]);
    expect(methodologyViolations).toEqual([]);
  });

  it("Gate 1c: audits exact function-level allowlist for kinds:['rule'], SQL kind='rule', kind IN ('rule'), and kind NOT IN ('rule')", () => {
    const expectedKindsRule: Record<string, number> = {
      "src/engine/object-rules.ts::fetchActiveRuleAssetsInRealms": 1,
      "src/engine/sea.ts::brief": 1,
      "src/engine/sea.ts::recallInternalSync": 1,
      "src/engine/slice.ts::exportRealmData": 1,
    };

    const expectedSqlKindEq: Record<string, number> = {
      "src/adapters/sqlite-db.ts::initSchema": 1,
      "src/adapters/sqlite-db.ts::countActiveRecordsByRealm": 1,
    };

    const expectedSqlKindIn: Record<string, number> = {};

    const expectedSqlKindNotIn: Record<string, number> = {
      "src/adapters/sqlite-db.ts::buildUnfiledVisibleObjectsCteAndPredicates": 1,
    };

    const actualKinds: Record<string, number> = {};
    const actualSqlEq: Record<string, number> = {};
    const actualSqlIn: Record<string, number> = {};
    const actualSqlNotIn: Record<string, number> = {};

    const mergeInto = (
      dst: Record<string, number>,
      src: Record<string, number>,
    ) => {
      for (const [k, v] of Object.entries(src)) {
        dst[k] = (dst[k] ?? 0) + v;
      }
    };

    for (const file of getProductionSourceFiles()) {
      const rel = relFromRepo(file);
      const srcText = fs.readFileSync(file, "utf8");
      const res = scanSqlAndKindRuleMatches(rel, srcText);
      mergeInto(actualKinds, res.kindsRule);
      mergeInto(actualSqlEq, res.sqlEq);
      mergeInto(actualSqlIn, res.sqlIn);
      mergeInto(actualSqlNotIn, res.sqlNotIn);
    }

    expect(actualKinds).toEqual(expectedKindsRule);
    expect(actualSqlEq).toEqual(expectedSqlKindEq);
    expect(actualSqlIn).toEqual(expectedSqlKindIn);
    expect(actualSqlNotIn).toEqual(expectedSqlKindNotIn);
  });

  it("Gate 1d: generated UI shell assets are strictly in sync with src/ui/shell/*", () => {
    const generatedPath = path.join(SRC_DIR, "server", "ui-shell.generated.ts");
    const existing = fs.readFileSync(generatedPath, "utf8");
    const expected = buildGeneratedUiShellTs();
    expect(existing).toBe(expected);
  });

  it("Parity: TS predicates, app.js mirror functions, badge formatting, and SQLite countActiveRecordsByRealm agree on all 4 fixtures", async () => {
    const appPreds = extractAppJsRulePredicates();
    expect(appPreds.RULE_SUBTYPE_METHODOLOGY).toBe(RULE_SUBTYPE_METHODOLOGY);

    const fixtures = [
      {
        name: "binding_null",
        rec: { kind: "rule", extKind: null as string | null },
        asset: true,
        binding: true,
        methodology: false,
        guidanceKind: "binding" as const,
      },
      {
        name: "methodology",
        rec: { kind: "rule", extKind: "methodology" as string | null },
        asset: true,
        binding: false,
        methodology: true,
        guidanceKind: "methodology" as const,
      },
      {
        name: "legacy_unknown_fail_closed",
        rec: { kind: "rule", extKind: "legacy_unknown" as string | null },
        asset: true,
        binding: true,
        methodology: false,
        guidanceKind: "binding" as const,
      },
      {
        name: "forged_finding_methodology",
        rec: { kind: "finding", extKind: "methodology" as string | null },
        asset: false,
        binding: false,
        methodology: false,
        guidanceKind: null,
      },
    ];

    for (const f of fixtures) {
      expect(isRuleAsset(f.rec), `${f.name}: TS isRuleAsset`).toBe(f.asset);
      expect(isBindingRule(f.rec), `${f.name}: TS isBindingRule`).toBe(f.binding);
      expect(isMethodologyRule(f.rec), `${f.name}: TS isMethodologyRule`).toBe(
        f.methodology,
      );
      expect(getRuleGuidanceKind(f.rec), `${f.name}: TS getRuleGuidanceKind`).toBe(
        f.guidanceKind,
      );

      expect(appPreds.isRuleAsset(f.rec), `${f.name}: app.js isRuleAsset`).toBe(
        f.asset,
      );
      expect(
        appPreds.isBindingRule(f.rec),
        `${f.name}: app.js isBindingRule`,
      ).toBe(f.binding);
      expect(
        appPreds.isMethodologyRule(f.rec),
        `${f.name}: app.js isMethodologyRule`,
      ).toBe(f.methodology);
    }

    // Null / undefined carriers
    for (const empty of [null, undefined]) {
      expect(isRuleAsset(empty)).toBe(false);
      expect(isBindingRule(empty)).toBe(false);
      expect(isMethodologyRule(empty)).toBe(false);
      expect(getRuleGuidanceKind(empty)).toBeNull();
      expect(appPreds.isRuleAsset(empty)).toBe(false);
      expect(appPreds.isBindingRule(empty)).toBe(false);
      expect(appPreds.isMethodologyRule(empty)).toBe(false);
    }

    // Badge formatting parity
    expect(formatBehaviorBadge("rule", "rule", null)).toBe("[rule]");
    expect(formatBehaviorBadge("rule", "rule", "legacy_unknown")).toBe("[rule]");
    expect(formatBehaviorBadge("rule", "rule", "methodology")).toBe(
      "[rule/methodology]",
    );
    expect(formatBehaviorBadge("conclusion", "finding", "methodology")).toBe(
      "[conclusion/methodology]",
    );

    // Real SQLite countActiveRecordsByRealm parity on all 4 fixture rows
    const homeDir = makeTempDir("meru-v095-parity-sql-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "ParityOrg",
      policy: "tree",
    });
    const human: Actor = { id: "human-1", kind: "human" };

    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: null,
      title: "Binding rule null extKind",
      payload: { body: "Must obey." },
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: "methodology",
      title: "When debugging -> four-step method",
      payload: { body: VALID_METHODOLOGY_BODY },
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: "legacy_unknown",
      title: "Legacy unknown extKind rule",
      payload: { body: "Fail-closed binding." },
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "finding",
      extKind: "methodology",
      title: "Forged finding carrying methodology extKind",
      payload: { body: "Not a rule." },
    });

    const counts = engine.db.countActiveRecordsByRealm({
      realmIds: [rootRealm.id],
      excludeSensitivities: ["secret"],
    });
    const rootCounts = counts.get(rootRealm.id);
    expect(rootCounts).toBeDefined();
    expect(rootCounts!.rules).toBe(2); // binding_null + legacy_unknown
    expect(rootCounts!.methodologies).toBe(1); // methodology
    expect(rootCounts!.conclusions).toBe(1); // forged_finding_methodology
  });

  it("Real-DB behavior: methodologies NEVER promote to wall, NEVER enter card activeRuleIds / hard_stale, NEVER block object delete/deactivate, yet STAY human-only on link/unlink", async () => {
    const homeDir = makeTempDir("meru-v095-behavior-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "RuleGovOrg",
      policy: "tree",
    });
    const humanRoot: Actor = { id: "human-root", kind: "human" };
    const humanA: Actor = { id: "human-a", kind: "human" };
    const agentA: Actor = { id: "agent-a", kind: "agent" };

    const realmA = engine.ledger.createRealm({
      actor: humanRoot,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "Team A",
      scope: "Team A work",
    });
    const realmB = engine.ledger.createRealm({
      actor: humanRoot,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-b",
      name: "Team B",
      scope: "Team B work",
    });

    // Hidden object in sibling realm /team-b (invisible to /team-a viewer)
    const hiddenObjB = engine.objects.createObject({
      actor: humanRoot,
      viewerRealmId: realmB.id,
      kind: "service",
      name: "hidden-b",
    });

    // Visible objects in /team-a
    const apiObjA = engine.objects.createObject({
      actor: humanA,
      viewerRealmId: realmA.id,
      kind: "service",
      name: "api",
    });
    const methOnlyObjA = engine.objects.createObject({
      actor: humanA,
      viewerRealmId: realmA.id,
      kind: "service",
      name: "meth-only",
    });
    const legacyBoundObjA = engine.objects.createObject({
      actor: humanA,
      viewerRealmId: realmA.id,
      kind: "service",
      name: "legacy-bound",
    });

    // 1. Root methodology bound to hidden sibling object in /team-b
    const hiddenBoundMeth = await engine.ledger.appendRecord({
      actor: humanRoot,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: "methodology",
      title: "Root methodology bound to hidden sibling object",
      payload: { body: VALID_METHODOLOGY_BODY },
      objectIds: [hiddenObjB.id],
    });
    // 2. Root binding rule bound to hidden sibling object in /team-b (SHOULD promote to wall for /team-a)
    const hiddenBoundBinding = await engine.ledger.appendRecord({
      actor: humanRoot,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: null,
      title: "Root binding rule bound to hidden sibling object",
      payload: { body: "Must promote to /team-a wall so binding rule never vanishes." },
      objectIds: [hiddenObjB.id],
    });

    // 3. Four fixtures inside /team-a linked to service:api
    const bindingApi = await engine.ledger.appendRecord({
      actor: humanA,
      viewerRealmId: realmA.id,
      kind: "rule",
      extKind: null,
      title: "API binding rule",
      payload: { body: "Verify digest before deploy." },
      objectIds: [apiObjA.id],
    });
    const methApi = await engine.ledger.appendRecord({
      actor: humanA,
      viewerRealmId: realmA.id,
      kind: "rule",
      extKind: "methodology",
      title: "When deploying API -> rollout guide",
      payload: { body: VALID_METHODOLOGY_BODY },
      objectIds: [apiObjA.id],
    });
    const legacyApi = await engine.ledger.appendRecord({
      actor: humanA,
      viewerRealmId: realmA.id,
      kind: "rule",
      extKind: "legacy_unknown",
      title: "API legacy unknown rule",
      payload: { body: "Fail-closed binding rule." },
      objectIds: [apiObjA.id],
    });
    const forgedApi = await engine.ledger.appendRecord({
      actor: agentA,
      viewerRealmId: realmA.id,
      kind: "finding",
      extKind: "methodology",
      title: "Forged finding on API",
      payload: { body: "Just a finding." },
      objectIds: [apiObjA.id],
    });

    // 4. Methodology-only object & legacy-unknown object
    const methOnlyRule = await engine.ledger.appendRecord({
      actor: humanA,
      viewerRealmId: realmA.id,
      kind: "rule",
      extKind: "methodology",
      title: "Methodology on meth-only",
      payload: { body: VALID_METHODOLOGY_BODY },
      objectIds: [methOnlyObjA.id],
    });
    await engine.ledger.appendRecord({
      actor: humanA,
      viewerRealmId: realmA.id,
      kind: "rule",
      extKind: "legacy_unknown",
      title: "Legacy unknown rule on legacy-bound",
      payload: { body: "Fail-closed: MUST block delete." },
      objectIds: [legacyBoundObjA.id],
    });

    // --- Verify Wall Rules & classifyRulesForViewer defense-in-depth ---
    const realms = engine.db.listRealms();
    const mounts = engine.db.listMounts();
    const scopeA = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: realmA.id,
      orgPolicy: "tree",
      includeDescendantSeabed: false,
    });
    const visA = createVisibilityHelpers({
      db: engine.db,
      realms,
      mounts,
      actor: agentA,
      viewerRealmId: realmA.id,
      scope: scopeA,
    });
    const visibleObjsA = visA.sanitizeObjects(
      engine.db.listObjects({
        orgId: org.id,
        realmIds: scopeA.readableLedgerIds,
      }),
    );

    const wallRulesA = collectWallRules({
      db: engine.db,
      realms,
      orgId: org.id,
      targetRealmId: realmA.id,
      scope: scopeA,
      vis: visA,
      sanitizedVisibleObjects: visibleObjsA,
    });
    expect(wallRulesA.map((r) => r.id)).toContain(hiddenBoundBinding.id);
    expect(wallRulesA.map((r) => r.id)).not.toContain(hiddenBoundMeth.id);

    // Direct classifyRulesForViewer call with unfiltered inputs (defense-in-depth)
    const directClassified = classifyRulesForViewer({
      db: engine.db,
      orgId: org.id,
      rules: [hiddenBoundMeth, hiddenBoundBinding, methApi, bindingApi, legacyApi, forgedApi],
      visibleObjectsById: new Map(visibleObjsA.map((o) => [o.id, o])),
      duplicateObjectKeys: new Set(),
      vis: visA,
    });
    expect(directClassified.wallRules.map((r) => r.id)).toEqual([
      hiddenBoundBinding.id,
    ]);
    expect(
      directClassified.scopedRules.map((s) => s.rule.id).sort(),
    ).toEqual([bindingApi.id, legacyApi.id].sort());

    // Brief for /team-a excludes methodologies from rules/realmRules/scopedObjectRules/buckets.rules
    const briefA = engine.sea.brief({
      actor: agentA,
      viewerRealmId: realmA.id,
      targetRealmId: realmA.id,
    });
    const briefRuleIds = briefA.middleMind.rules.items.map((r) => r.id);
    expect(briefRuleIds).toContain(hiddenBoundBinding.id);
    expect(briefRuleIds).toContain(bindingApi.id);
    expect(briefRuleIds).toContain(legacyApi.id);
    expect(briefRuleIds).not.toContain(hiddenBoundMeth.id);
    expect(briefRuleIds).not.toContain(methApi.id);
    expect(briefRuleIds).not.toContain(methOnlyRule.id);
    expect(briefA.buckets.rules).toBe(briefRuleIds.length);
    expect(briefA.middleMind.realmRules?.map((r) => r.id)).not.toContain(
      hiddenBoundMeth.id,
    );
    expect(briefA.middleMind.scopedObjectRules?.map((r) => r.id)).not.toContain(
      methApi.id,
    );

    // --- Verify collectObjectScopedRules, settle card_object, freshness, settle card_realm ---
    const scopedApiRules = collectObjectScopedRules({
      db: engine.db,
      realms,
      orgId: org.id,
      object: apiObjA,
      objectKind: apiObjA.kind,
      objectName: apiObjA.name,
      scopedRealmId: realmA.id,
      scope: scopeA,
      vis: visA,
      sanitizedVisibleObjects: visibleObjsA,
    });
    expect(scopedApiRules.map((r) => r.id).sort()).toEqual(
      [bindingApi.id, legacyApi.id].sort(),
    );

    const cardObj = await engine.sea.settle({
      actor: agentA,
      viewerRealmId: realmA.id,
      layer: "card_object",
      about: apiObjA.id,
      narrativeMd: "API summary card",
    });
    expect(
      ((cardObj.hardFacts.activeRuleIds as string[]) ?? []).slice().sort(),
    ).toEqual([bindingApi.id, legacyApi.id].sort());

    // Add a NEW methodology linked to service:api AFTER settling -> card MUST stay fresh!
    await engine.ledger.appendRecord({
      actor: humanA,
      viewerRealmId: realmA.id,
      kind: "rule",
      extKind: "methodology",
      title: "Post-settle methodology on API",
      payload: { body: VALID_METHODOLOGY_BODY },
      objectIds: [apiObjA.id],
    });
    const rawCardObj = engine.db.getDistillation(cardObj.id)!;
    const freshness = evaluateCardObjectFreshness({
      db: engine.db,
      realms,
      orgId: org.id,
      dist: rawCardObj,
      object: apiObjA,
      scope: scopeA,
      vis: visA,
      sanitizedVisibleObjects: visibleObjsA,
    });
    expect(freshness.status).toBe("fresh");
    expect(freshness.addedRuleIds).toEqual([]);

    // Settle card_realm -> activeRuleIds excludes methodologies!
    const cardRealm = await engine.sea.settle({
      actor: agentA,
      viewerRealmId: realmA.id,
      layer: "card_realm",
      periodKey: "2026-12",
      narrativeMd: "Team A realm card",
    });
    const realmActiveRuleIds = (cardRealm.hardFacts.activeRuleIds as string[]) ?? [];
    expect(realmActiveRuleIds).toContain(bindingApi.id);
    expect(realmActiveRuleIds).toContain(legacyApi.id);
    expect(realmActiveRuleIds).not.toContain(methApi.id);
    expect(realmActiveRuleIds).not.toContain(methOnlyRule.id);

    // --- Verify Object Deactivate & Delete Guards (hasActiveRulesOnObjectHierarchy) ---
    expect(
      hasActiveRulesOnObjectHierarchy({
        db: engine.db,
        realms,
        orgId: org.id,
        objectId: methOnlyObjA.id,
        includeAncestors: true,
      }),
    ).toBe(false);
    expect(
      hasActiveRulesOnObjectHierarchy({
        db: engine.db,
        realms,
        orgId: org.id,
        objectId: legacyBoundObjA.id,
        includeAncestors: false,
      }),
    ).toBe(true);

    // Agent CAN deactivate (with --because) and delete meth-only object (no binding rule locks it)
    const deactivated = engine.objects.setObjectState({
      actor: agentA,
      viewerRealmId: realmA.id,
      objectId: methOnlyObjA.id,
      state: "inactive",
      label: "retired",
      because: forgedApi.id,
    });
    expect(deactivated.object.state).toBe("inactive");
    const deletedMethOnly = engine.objects.deleteObject({
      actor: humanA,
      viewerRealmId: realmA.id,
      objectId: methOnlyObjA.id,
    });
    expect(deletedMethOnly).toBe(true);

    // Deactivating or deleting legacy-bound object MUST still fail (fail-closed)
    expect(() =>
      engine.objects.setObjectState({
        actor: agentA,
        viewerRealmId: realmA.id,
        objectId: legacyBoundObjA.id,
        state: "inactive",
        label: "retired",
        because: forgedApi.id,
      }),
    ).toThrow(/active rules/i);
    expect(() =>
      engine.objects.deleteObject({
        actor: humanA,
        viewerRealmId: realmA.id,
        objectId: legacyBoundObjA.id,
      }),
    ).toThrow(/active rule/i);

    // --- Verify Human-Only & Non-Cookie ACL Preserved for Methodologies (isRuleAsset) ---
    const agentSurface = new LocalMindSurface({
      engine,
      principal: {
        actor: agentA,
        boundRealmId: realmA.id,
        orgId: org.id,
        writeScope: "self",
        authKind: "local",
      },
    });
    const cookieHumanSurface = new LocalMindSurface({
      engine,
      principal: {
        actor: humanA,
        boundRealmId: realmA.id,
        orgId: org.id,
        writeScope: "self",
        authKind: "cookie",
      },
    });
    const humanSurface = new LocalMindSurface({
      engine,
      principal: {
        actor: humanA,
        boundRealmId: realmA.id,
        orgId: org.id,
        writeScope: "self",
        authKind: "local",
      },
    });

    await expect(
      agentSurface.linkObject({
        entryId: methApi.id,
        objectRef: legacyBoundObjA.id,
      }),
    ).rejects.toThrow(/human/i);
    await expect(
      agentSurface.unlinkObject({
        entryId: methApi.id,
        objectRef: apiObjA.id,
      }),
    ).rejects.toThrow(/human/i);
    await expect(
      cookieHumanSurface.linkObject({
        entryId: methApi.id,
        objectRef: legacyBoundObjA.id,
      }),
    ).rejects.toThrow(/browser|cookie|cli|rule/i);
    await expect(
      cookieHumanSurface.unlinkObject({
        entryId: methApi.id,
        objectRef: apiObjA.id,
      }),
    ).rejects.toThrow(/browser|cookie|cli|rule/i);
    expect(() =>
      engine.objects.linkEntryObject({
        actor: agentA,
        viewerRealmId: realmA.id,
        entryId: methApi.id,
        objectId: legacyBoundObjA.id,
      }),
    ).toThrow(/rule|human|denied|forbidden/i);
    expect(() =>
      engine.objects.unlinkEntryObject({
        actor: agentA,
        viewerRealmId: realmA.id,
        entryId: methApi.id,
        objectId: apiObjA.id,
      }),
    ).toThrow(/rule|human|denied|forbidden/i);
    expect(() =>
      engine.objects.tagEntryResource({
        actor: agentA,
        viewerRealmId: realmA.id,
        entryId: methApi.id,
        tag: "service:api",
      }),
    ).toThrow(/rule|human|denied|forbidden/i);

    // Human CAN still link/unlink methodology
    const linkedByHuman = await humanSurface.linkObject({
      entryId: methApi.id,
      objectRef: legacyBoundObjA.id,
    });
    expect(linkedByHuman.objectId).toBe(legacyBoundObjA.id);
    const unlinkedByHuman = await humanSurface.unlinkObject({
      entryId: methApi.id,
      objectRef: legacyBoundObjA.id,
    });
    expect(unlinkedByHuman).toBe(true);

    // Unfiled exclusion: unlinked methodology is NEVER unfiled (asset-level rule)
    const unlinkedMeth = await engine.ledger.appendRecord({
      actor: humanA,
      viewerRealmId: realmA.id,
      kind: "rule",
      extKind: "methodology",
      title: "Unlinked methodology in team-a",
      payload: { body: VALID_METHODOLOGY_BODY },
    });
    expect(
      isRecordUnfiledRelativeToVisibleObjects({
        record: unlinkedMeth,
        linkedObjectIds: [],
        resourceTags: [],
        visibleObjectIdSet: new Set(),
        visibleObjectKeySet: new Set(),
      }),
    ).toBe(false);
    // Change log classifies methodology as rule asset class
    const changes = engine.db.listChangeLog({
      orgId: org.id,
      sinceSeq: 0,
      limit: 500,
    }).entries;
    const methChange = changes.find((c) => c.entityId === unlinkedMeth.id);
    expect(methChange?.assetClass).toBe("rule");

    // --- Verify SliceExporter separates binding rules vs methodologies ---
    const sliceOut = makeTempDir("meru-v095-slice-");
    await engine.slice.exportSlice({
      actor: agentA,
      viewerRealmId: realmA.id,
      outDir: sliceOut,
    });
    const exportedRules = JSON.parse(
      fs.readFileSync(path.join(sliceOut, "self", "rules.json"), "utf8"),
    ) as Array<{ id: string }>;
    const exportedMethods = JSON.parse(
      fs.readFileSync(path.join(sliceOut, "self", "methodologies.json"), "utf8"),
    ) as Array<{ id: string }>;
    const exportedBriefMd = fs.readFileSync(
      path.join(sliceOut, "BRIEF.md"),
      "utf8",
    );
    expect(exportedRules.map((r) => r.id)).toContain(bindingApi.id);
    expect(exportedRules.map((r) => r.id)).toContain(legacyApi.id);
    expect(exportedRules.map((r) => r.id)).not.toContain(methApi.id);
    expect(exportedMethods.map((r) => r.id)).toContain(methApi.id);
    expect(exportedBriefMd).not.toContain(methApi.id);
  });

  it("Doctor zero_rules_org counts ONLY binding rules (methodologies alone still trigger zero_rules_org) and search ranking boosts ONLY binding rules", async () => {
    const homeDir = makeTempDir("meru-v095-doctor-search-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "DoctorMethOrg",
      policy: "open",
    });
    const human: Actor = { id: "human-1", kind: "human" };
    const agent: Actor = { id: "agent-1", kind: "agent" };

    // 20 conclusions + 2 methodologies + 0 binding rules
    for (let i = 0; i < 20; i += 1) {
      await engine.ledger.appendRecord({
        actor: agent,
        viewerRealmId: rootRealm.id,
        kind: "finding",
        title: `Finding ${i}`,
        payload: { body: `Observation ${i}` },
      });
    }
    const methRec = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: "methodology",
      title: "When handling zephyr outage -> zephyr runbook",
      payload: { body: `${VALID_METHODOLOGY_BODY}\nzephyr checklist step 1` },
      occurredAt: "2026-12-01",
    });
    await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: "methodology",
      title: "When onboarding -> setup guide",
      payload: { body: VALID_METHODOLOGY_BODY },
    });

    const tree = engine.sea.tree({
      actor: agent,
      viewerRealmId: rootRealm.id,
      depth: "all",
      includeObjects: true,
    });
    const report = runRealmDoctor(tree);
    expect(report.summary.totalDirectRules).toBe(0);
    expect(report.findings.some((f) => f.code === "zero_rules_org")).toBe(true);

    // Search ranking: dated decision outranks methodology on identical query token,
    // while binding rule outranks dated decision!
    const datedDecision = await engine.ledger.appendRecord({
      actor: agent,
      viewerRealmId: rootRealm.id,
      kind: "decision",
      appliesWhen: "When this policy applies",
      title: "Zephyr architecture choice",
      payload: { body: "zephyr decision details" },
      occurredAt: "2026-12-01",
    });
    const bindingRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: null,
      title: "Zephyr invariant rule",
      payload: { body: "zephyr must never skip check" },
      occurredAt: "2026-12-01",
    });

    const searchRes = await engine.sea.recall({
      actor: agent,
      viewerRealmId: rootRealm.id,
      query: "zephyr",
      limit: 10,
    });
    const rankedIds = searchRes.items.map((it) => it.id);
    const bindingIdx = rankedIds.indexOf(bindingRule.id);
    const decisionIdx = rankedIds.indexOf(datedDecision.id);
    const methIdx = rankedIds.indexOf(methRec.id);
    expect(bindingIdx).toBeGreaterThanOrEqual(0);
    expect(decisionIdx).toBeGreaterThanOrEqual(0);
    expect(methIdx).toBeGreaterThanOrEqual(0);
    expect(bindingIdx).toBeLessThan(decisionIdx);
    expect(decisionIdx).toBeLessThan(methIdx);
  });

  it("R1 P1-6 regression: legacy pre-v0.9.5 card_object snapshot containing methodology IDs in activeRuleIds stays fresh until a real binding rule changes", async () => {
    const homeDir = makeTempDir("meru-v095-p1-6-legacy-card-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "LegacyCardOrg",
      policy: "open",
    });
    const human: Actor = { id: "human-1", kind: "human" };
    const agent: Actor = { id: "agent-1", kind: "agent" };

    const apiObj = engine.objects.createObject({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "service",
      name: "legacy-api",
    });
    const bindingRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      title: "Legacy API binding rule",
      payload: { body: "Require TLS 1.3." },
      objectIds: [apiObj.id],
    });
    const methRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: "methodology",
      title: "When upgrading legacy API -> rollout guide",
      payload: { body: VALID_METHODOLOGY_BODY },
      objectIds: [apiObj.id],
    });

    const card = await engine.sea.settle({
      actor: agent,
      viewerRealmId: rootRealm.id,
      layer: "card_object",
      about: apiObj.id,
      narrativeMd: "LEGACY_CARD_VISIBLE_BODY_42",
    });

    // Mutate stored hard_facts_json in SQLite to simulate a pre-v0.9.5 snapshot
    // where `activeRuleIds` contained BOTH `bindingRule.id` AND `methRule.id` (preserving raw basisRealmIds).
    const rawStoredCard = engine.db.getDistillation(card.id)!;
    const rawDb = new DatabaseSync(path.join(homeDir, "mind.sqlite"));
    try {
      const legacyHardFacts = {
        ...rawStoredCard.hardFacts,
        activeRuleIds: [bindingRule.id, methRule.id],
      };
      rawDb
        .prepare("UPDATE distillations SET hard_facts_json = ? WHERE id = ?")
        .run(JSON.stringify(legacyHardFacts), card.id);
    } finally {
      rawDb.close();
    }

    // Card MUST stay fresh and keep its narrative body visible on `show <object>`!
    const shownFresh = await engine.sea.show({
      actor: agent,
      viewerRealmId: rootRealm.id,
      ref: "service:legacy-api",
    });
    expect(shownFresh.refType).toBe("object");
    if (shownFresh.refType !== "object") throw new Error("expected object");
    expect(shownFresh.card.cardFreshness?.status).toBe("fresh");
    expect(shownFresh.card.cardFreshness?.removedRuleIds).toEqual([]);
    expect(shownFresh.card.narrativeCard?.safeNarrativeMd).toContain(
      "LEGACY_CARD_VISIBLE_BODY_42",
    );

    // Now unlink the REAL binding rule from apiObj -> card MUST flip to hard_stale (rule_removed) and hide body!
    engine.objects.unlinkEntryObject({
      actor: human,
      viewerRealmId: rootRealm.id,
      entryId: bindingRule.id,
      objectId: apiObj.id,
    });
    const shownStale = await engine.sea.show({
      actor: agent,
      viewerRealmId: rootRealm.id,
      ref: "service:legacy-api",
    });
    expect(shownStale.refType).toBe("object");
    if (shownStale.refType !== "object") throw new Error("expected object");
    expect(shownStale.card.cardFreshness?.status).toBe("hard_stale");
    expect(shownStale.card.cardFreshness?.removedRuleIds).toEqual([
      bindingRule.id,
    ]);
    expect(shownStale.card.narrativeCard?.safeNarrativeMd ?? null).toBeNull();
    expect(shownStale.card.narrativeCard?.narrativeMd ?? null).toBeNull();
  });

  it("R1 P2-4 T1 mutation checks: hardened AST/SQL gates catch switch, rogue extKind, and SQL kind IN ('rule'), and behavioral T1 checks catch bypassed isBindingRule filters", async () => {
    // 1. T1 AST mutant: switch (rec.kind) { case "rule": ... } and constant/alias CaseClause MUST be caught
    const switchMutant = `
      export function sneakySwitch(rec: { kind: string; extKind: string | null }) {
        const M = RULE_SUBTYPE_METHODOLOGY;
        const R = "rule";
        switch (rec.kind) {
          case "rule": return 1;
          case R: return 2;
        }
        switch (rec.extKind) {
          case RULE_SUBTYPE_METHODOLOGY: return 3;
          case M: return 4;
          default: return 0;
        }
      }
    `;
    const swRes = scanAstRuleViolations("src/engine/mutant.ts", switchMutant);
    expect(swRes.ruleViolations.length).toBe(2);
    expect(swRes.ruleViolations[0]).toContain('case "rule"');
    expect(swRes.ruleViolations[1]).toContain("case R");
    expect(swRes.methodologyViolations.length).toBe(2);
    expect(swRes.methodologyViolations[0]).toContain(
      "case RULE_SUBTYPE_METHODOLOGY",
    );
    expect(swRes.methodologyViolations[1]).toContain("case M");

    // 2. T1 AST mutant: rogue extKind === "methodology" or extKind === RULE_SUBTYPE_METHODOLOGY MUST be caught
    const extMutant = `
      export function sneakyMeth(rec: { kind: string; extKind: string | null }) {
        if (rec.extKind === "methodology") return true;
        return rec.extKind === RULE_SUBTYPE_METHODOLOGY;
      }
    `;
    const extRes = scanAstRuleViolations("src/engine/mutant.ts", extMutant);
    expect(extRes.methodologyViolations.length).toBe(2);

    // 2b. R3 P2-6 T1 AST mutant: shadowed local variable across functions / inside ALLOWED_RULE_AST_CONTEXTS
    const shadowMutant = `
      const T = "other";
      export function unrelated() {
        const T = "rule";
        return T;
      }
      export function sneakyInnerShadow(rec: { extKind: string | null }) {
        const T = RULE_SUBTYPE_METHODOLOGY;
        switch (rec.extKind) {
          case T: return true;
          default: return false;
        }
      }
      export function isRuleAsset(rec: { kind: string; extKind: string | null }) {
        const T = RULE_SUBTYPE_METHODOLOGY;
        switch (rec.extKind) {
          case T: return true;
          default: return rec.kind === "rule";
        }
      }
    `;
    const shadowRes = scanAstRuleViolations(
      "src/rule-semantics.ts",
      shadowMutant,
    );
    expect(shadowRes.methodologyViolations.length).toBe(2);
    expect(shadowRes.methodologyViolations[0]).toContain("sneakyInnerShadow");
    expect(shadowRes.methodologyViolations[1]).toContain("isRuleAsset");
    expect(shadowRes.ruleViolations).toEqual([]);

    // 2c. R3 P2-6 T1 AST mutant: renamed import `import { RULE_SUBTYPE_METHODOLOGY as M }`
    const importAliasMutant = `
      import { RULE_SUBTYPE_METHODOLOGY as M } from "../rule-semantics.js";
      export function sneakyImportAlias(rec: { extKind: string | null }) {
        switch (rec.extKind) {
          case M: return true;
          default: return false;
        }
      }
      export function safeLocalShadow(x: string) {
        const M = "other";
        return x === M;
      }
    `;
    const importAliasRes = scanAstRuleViolations(
      "src/engine/mutant.ts",
      importAliasMutant,
    );
    expect(importAliasRes.methodologyViolations.length).toBe(1);
    expect(importAliasRes.methodologyViolations[0]).toContain("sneakyImportAlias");
    expect(importAliasRes.methodologyViolations[0]).toContain("case M");
    expect(importAliasRes.ruleViolations).toEqual([]);

    // 2d. R4 P2-3 T1 AST mutants: standalone destructuring assignment, cross-block `var` hoisting,
    //     and duplicate conflicting `var` declarations (monotonic convergence, zero hang!)
    const destructAssignMutant = `
      export function sneakyDestructAssign(
        S: { RULE_SUBTYPE_METHODOLOGY: string },
        rec: { extKind: string | null },
      ) {
        let M: string;
        ({ RULE_SUBTYPE_METHODOLOGY: M } = S);
        if (rec.extKind === M) {
          return true;
        }
        return false;
      }
    `;
    const destructAssignRes = scanAstRuleViolations(
      "src/engine/mutant.ts",
      destructAssignMutant,
    );
    expect(destructAssignRes.methodologyViolations.length).toBe(1);
    expect(destructAssignRes.methodologyViolations[0]).toContain(
      "sneakyDestructAssign",
    );
    expect(destructAssignRes.methodologyViolations[0]).toContain(
      "rec.extKind === M",
    );

    const crossBlockVarMutant = `
      export function sneakyCrossBlockVar(rec: { extKind: string | null }) {
        {
          var X = RULE_SUBTYPE_METHODOLOGY;
        }
        if (rec.extKind === X) {
          return true;
        }
        return false;
      }
      export function safeCrossBlockLet(rec: { extKind: string | null }) {
        {
          let Y = RULE_SUBTYPE_METHODOLOGY;
          void Y;
        }
        return rec.extKind === "other";
      }
    `;
    const crossBlockVarRes = scanAstRuleViolations(
      "src/engine/mutant.ts",
      crossBlockVarMutant,
    );
    expect(crossBlockVarRes.methodologyViolations.length).toBe(1);
    expect(crossBlockVarRes.methodologyViolations[0]).toContain(
      "sneakyCrossBlockVar",
    );
    expect(crossBlockVarRes.methodologyViolations[0]).toContain(
      "rec.extKind === X",
    );

    const topLevelCrossBlockVarRes = scanAstRuleViolations(
      "src/engine/mutant.ts",
      `{ var X = RULE_SUBTYPE_METHODOLOGY; }\nif (rec.extKind === X) {}`,
    );
    expect(topLevelCrossBlockVarRes.methodologyViolations.length).toBe(1);
    expect(topLevelCrossBlockVarRes.methodologyViolations[0]).toContain(
      "rec.extKind === X",
    );

    const duplicateVarMutant = `
      export function dupVarNoHang(rec: { kind: string }) {
        var K: string = "rule";
        var K: string = "other";
        return rec.kind === K;
      }
    `;
    const t0 = Date.now();
    const dupVarRes = scanAstRuleViolations(
      "src/engine/mutant.ts",
      duplicateVarMutant,
    );
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(dupVarRes.ruleViolations).toEqual([]);
    expect(dupVarRes.methodologyViolations).toEqual([]);

    // 2e. R5 P2-3 T1 AST mutants: `var` initializer evaluated in its declaring lexical block scope
    //     before hoisting binding to the enclosing var-scope (catches inner `const Local` -> `var K = Local`)
    const varFromInnerConstRuleMutant = `
      const K = "other";
      export function sneakyVarFromInnerConst(rec: { kind: string }) {
        {
          const Local = "rule";
          var K = Local;
          return rec.kind === K;
        }
      }
    `;
    const varFromInnerConstRuleRes = scanAstRuleViolations(
      "src/engine/mutant.ts",
      varFromInnerConstRuleMutant,
    );
    expect(varFromInnerConstRuleRes.ruleViolations.length).toBe(1);
    expect(varFromInnerConstRuleRes.ruleViolations[0]).toContain(
      "rec.kind === K",
    );

    const varFromInnerConstAfterBlockMutant = `
      export function sneakyVarFromInnerConstAfterBlock(rec: { kind: string }) {
        {
          const Local = "rule";
          var K = Local;
        }
        return rec.kind === K;
      }
    `;
    const varFromInnerConstAfterBlockRes = scanAstRuleViolations(
      "src/engine/mutant.ts",
      varFromInnerConstAfterBlockMutant,
    );
    expect(varFromInnerConstAfterBlockRes.ruleViolations.length).toBe(1);
    expect(varFromInnerConstAfterBlockRes.ruleViolations[0]).toContain(
      "rec.kind === K",
    );

    const varFromInnerConstMethSwitchMutant = `
      export function sneakyVarMethSwitch(rec: { extKind: string | null }) {
        {
          const Local = RULE_SUBTYPE_METHODOLOGY;
          var K = Local;
          switch (rec.extKind) {
            case K: return true;
            default: return false;
          }
        }
      }
    `;
    const varFromInnerConstMethSwitchRes = scanAstRuleViolations(
      "src/engine/mutant.ts",
      varFromInnerConstMethSwitchMutant,
    );
    expect(varFromInnerConstMethSwitchRes.methodologyViolations.length).toBe(1);
    expect(varFromInnerConstMethSwitchRes.methodologyViolations[0]).toContain(
      "case K",
    );

    // 2f. R6 P2-2 T1 AST mutants: cross-scope hoisted `var` inside nested block propagating to
    //     subsequent outer declarations (`const Alias = K`, `const Alias = M`, chained & nested),
    //     while inner `let`/`const` shadowing MUST NOT leak outward.
    const hoistedVarOuterAliasRuleMutant = `
      export function sneakyHoistedVarRuleAlias(rec: { kind: string }) {
        {
          var K = "rule";
        }
        const Alias = K;
        return rec.kind === Alias;
      }
    `;
    const hoistedVarOuterAliasRuleRes = scanAstRuleViolations(
      "src/engine/mutant.ts",
      hoistedVarOuterAliasRuleMutant,
    );
    expect(hoistedVarOuterAliasRuleRes.ruleViolations.length).toBe(1);
    expect(hoistedVarOuterAliasRuleRes.ruleViolations[0]).toContain(
      "rec.kind === Alias",
    );

    const hoistedVarOuterAliasMethMutant = `
      export function sneakyHoistedVarMethAlias(rec: { extKind: string | null }) {
        {
          var M = RULE_SUBTYPE_METHODOLOGY;
        }
        const Alias = M;
        return rec.extKind === Alias;
      }
    `;
    const hoistedVarOuterAliasMethRes = scanAstRuleViolations(
      "src/engine/mutant.ts",
      hoistedVarOuterAliasMethMutant,
    );
    expect(hoistedVarOuterAliasMethRes.methodologyViolations.length).toBe(1);
    expect(hoistedVarOuterAliasMethRes.methodologyViolations[0]).toContain(
      "rec.extKind === Alias",
    );

    const hoistedVarNestedBlockAndChainMutant = `
      const K = "other";
      export function sneakyNestedHoistChain(rec: { kind: string }) {
        {
          {
            const Local = "rule";
            var K = Local;
          }
          const MidAlias = K;
          const FinalAlias = MidAlias;
          return rec.kind === FinalAlias;
        }
      }
    `;
    const hoistedVarNestedBlockAndChainRes = scanAstRuleViolations(
      "src/engine/mutant.ts",
      hoistedVarNestedBlockAndChainMutant,
    );
    expect(hoistedVarNestedBlockAndChainRes.ruleViolations.length).toBe(1);
    expect(hoistedVarNestedBlockAndChainRes.ruleViolations[0]).toContain(
      "rec.kind === FinalAlias",
    );

    const shadowedLetNoLeakMutant = `
      const K = "other";
      export function safeShadowedLetOuterAlias(rec: { kind: string }) {
        {
          let K = "rule";
          void K;
        }
        const Alias = K;
        return rec.kind === Alias;
      }
      export function safeShadowedLetNoOuter(rec: { kind: string }) {
        {
          let LocalOnly = "rule";
          void LocalOnly;
        }
        const Alias = LocalOnly;
        return rec.kind === Alias;
      }
      export function safeInnerConstDoesNotLeakOnSiblingVar(rec: { kind: string }) {
        const Other = "safe";
        {
          const Other = "rule";
          var Unrelated = "noop";
          void Other;
          void Unrelated;
        }
        const Alias = Other;
        return rec.kind === Alias;
      }
    `;
    const shadowedLetNoLeakRes = scanAstRuleViolations(
      "src/engine/mutant.ts",
      shadowedLetNoLeakMutant,
    );
    expect(shadowedLetNoLeakRes.ruleViolations).toEqual([]);
    expect(shadowedLetNoLeakRes.methodologyViolations).toEqual([]);

    // 3. T1 SQL mutant: kind IN ('rule', 'decision') (mixed case) MUST be caught
    const sqlInMutant = `
      function sneakyQuery() {
        return "SELECT id FROM records WHERE r.kind in ('rule', 'decision')";
      }
    `;
    const sqlRes = scanSqlAndKindRuleMatches("src/adapters/mutant.ts", sqlInMutant);
    expect(sqlRes.sqlIn["src/adapters/mutant.ts::sneakyQuery"]).toBe(1);

    // 4. Behavioral T1 mutation check: wall promotion (classifyRulesForViewer) & card_realm activeRuleIds
    //    Prove that bypassing `isBindingRule` filtering causes methodologies to leak, while production filters block it!
    const homeDir = makeTempDir("meru-v095-p2-4-t1-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { org, rootRealm } = engine.ledger.createOrg({
      name: "T1MutationOrg",
      policy: "tree",
    });
    const human: Actor = { id: "human-1", kind: "human" };
    const agent: Actor = { id: "agent-1", kind: "agent" };
    const teamA = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-a",
      name: "Team A",
    });
    const teamB = engine.ledger.createRealm({
      actor: human,
      orgId: org.id,
      parentId: rootRealm.id,
      slug: "team-b",
      name: "Team B",
    });
    const hiddenObj = engine.objects.createObject({
      actor: human,
      viewerRealmId: teamB.id,
      kind: "service",
      name: "hidden-svc",
    });
    const bindingRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      title: "Real binding rule",
      payload: { body: "Must hold." },
      objectIds: [hiddenObj.id],
    });
    const methRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      extKind: "methodology",
      title: "When debugging hidden svc -> runbook",
      payload: { body: VALID_METHODOLOGY_BODY },
      objectIds: [hiddenObj.id],
    });
    const teamAMeth = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: teamA.id,
      kind: "rule",
      extKind: "methodology",
      title: "When triaging team-a -> checklist",
      payload: { body: VALID_METHODOLOGY_BODY },
    });

    const realms = engine.db.listRealms();
    const mounts = engine.db.listMounts();
    const scopeA = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: teamA.id,
      orgPolicy: "tree",
      includeDescendantSeabed: false,
    });
    const visA = createVisibilityHelpers({
      db: engine.db,
      realms,
      mounts,
      actor: agent,
      viewerRealmId: teamA.id,
      scope: scopeA,
    });

    // Real production classifyRulesForViewer filters out methodologies
    const realWallIds = classifyRulesForViewer({
      db: engine.db,
      orgId: org.id,
      rules: [bindingRule, methRule],
      visibleObjectsById: new Map(),
      duplicateObjectKeys: new Set(),
      vis: visA,
    }).wallRules.map((r) => r.id);
    expect(realWallIds).toEqual([bindingRule.id]);
    expect(realWallIds).not.toContain(methRule.id);

    // Mutant without `isBindingRule` filter leaks `methRule.id` onto wall!
    const mutantWallIds = [bindingRule, methRule]
      .filter((r) => isRuleAsset(r))
      .map((r) => r.id);
    expect(mutantWallIds).toContain(methRule.id);
    expect(mutantWallIds).not.toEqual(realWallIds);

    // Real production `settle --layer card_realm` excludes `teamAMeth` from `activeRuleIds`
    const cardRealm = await engine.sea.settle({
      actor: agent,
      viewerRealmId: teamA.id,
      layer: "card_realm",
      periodKey: "2026-12",
      narrativeMd: "Team A card",
    });
    const realCardRealmRuleIds =
      (cardRealm.hardFacts.activeRuleIds as string[]) ?? [];
    expect(realCardRealmRuleIds).not.toContain(teamAMeth.id);

    // Mutant without `isBindingRule` filter on `db.listRecords` leaks `teamAMeth.id`!
    const mutantCardRealmRuleIds = engine.db
      .listRecords({ realmIds: [teamA.id], includeSuperseded: false })
      .items.filter((r) => isRuleAsset(r))
      .map((r) => r.id);
    expect(mutantCardRealmRuleIds).toContain(teamAMeth.id);
    expect(mutantCardRealmRuleIds).not.toEqual(realCardRealmRuleIds);
  });

  it("R2 P2-1 regression: redacting a binding rule cited by card_object keeps cascade retraction (zero body exposed) AND projects body-free hard_stale / rule_removed on ObjectCard", async () => {
    const homeDir = makeTempDir("meru-v095-r2-p2-1-");
    const engine = await createMindEngine({ homeDir, enableVector: false });
    openEngines.push(engine);

    const { rootRealm } = engine.ledger.createOrg({
      name: "RedactCardFreshnessOrg",
      policy: "open",
    });
    const human: Actor = { id: "matthew", kind: "human" };
    const agent: Actor = { id: "agent-1", kind: "agent" };

    const apiObj = engine.objects.createObject({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "service",
      name: "redact-card-api",
    });
    const bindingRule = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: rootRealm.id,
      kind: "rule",
      title: "Temporary binding rule before redaction",
      payload: { body: "Must pass smoke test." },
      objectIds: [apiObj.id],
    });
    const card = await engine.sea.settle({
      actor: agent,
      viewerRealmId: rootRealm.id,
      layer: "card_object",
      about: "service:redact-card-api",
      narrativeMd: "SENSITIVE_RETRACTED_NARRATIVE_CANARY_9911",
    });

    const beforeShow = await engine.sea.show({
      actor: agent,
      viewerRealmId: rootRealm.id,
      ref: "service:redact-card-api",
    });
    expect(beforeShow.refType).toBe("object");
    if (beforeShow.refType !== "object") throw new Error("expected object");
    expect(beforeShow.card.cardFreshness?.status).toBe("fresh");
    expect(beforeShow.card.narrativeCard?.safeNarrativeMd).toContain(
      "SENSITIVE_RETRACTED_NARRATIVE_CANARY_9911",
    );

    // Redact the binding rule -> DB cascade-retracts card_object, hides ALL narrative body,
    // AND ObjectCard projects body-free cardFreshness: hard_stale / rule_removed!
    const redactRes = engine.ledger.redact({
      actor: human,
      viewerRealmId: rootRealm.id,
      entryId: bindingRule.id,
      reason: "Rule retracted for R2 P2-1 test",
    });
    expect(redactRes.retractedDistillationIds).toContain(card.id);
    const dbCard = engine.db.getDistillation(card.id)!;
    expect(dbCard.status).toBe("retracted");
    expect(dbCard.narrativeMd).toBe("[REDACTED]");

    const afterShow = await engine.sea.show({
      actor: agent,
      viewerRealmId: rootRealm.id,
      ref: "service:redact-card-api",
    });
    expect(afterShow.refType).toBe("object");
    if (afterShow.refType !== "object") throw new Error("expected object");
    expect(afterShow.card.narrativeCard).toBeUndefined();
    expect(JSON.stringify(afterShow)).not.toContain(
      "SENSITIVE_RETRACTED_NARRATIVE_CANARY_9911",
    );
    expect(afterShow.card.cardFreshness?.status).toBe("hard_stale");
    expect(afterShow.card.cardFreshness?.removedRuleIds).toEqual([
      bindingRule.id,
    ]);
    expect(afterShow.card.cardFreshness?.reasons[0]?.kind).toBe("rule_removed");

    // Re-settling a new card_object clears hard_stale cleanly back to fresh
    await engine.sea.settle({
      actor: agent,
      viewerRealmId: rootRealm.id,
      layer: "card_object",
      about: "service:redact-card-api",
      narrativeMd: "Fresh card settled after rule redaction.",
    });
    const resettledShow = await engine.sea.show({
      actor: agent,
      viewerRealmId: rootRealm.id,
      ref: "service:redact-card-api",
    });
    expect(resettledShow.refType).toBe("object");
    if (resettledShow.refType !== "object") throw new Error("expected object");
    expect(resettledShow.card.cardFreshness?.status).toBe("fresh");
    expect(resettledShow.card.narrativeCard?.safeNarrativeMd).toContain(
      "Fresh card settled after rule redaction.",
    );
  });
});
