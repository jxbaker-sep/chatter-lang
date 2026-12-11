import {
  Program, Statement, Expression, Located,
  SayStatement, ConstantDeclaration, FunctionDeclaration, FunctionParam,
  CallStatement, ReturnStatement, BinaryExpression, UnaryExpression,
  IfStatement, RepeatStatement,
  VarDeclaration, ChangeStatement, ChangeItemStatement, ChangeFieldStatement, CompoundAssignStatement,
  ListLiteral, ItemAccessExpression, LastItemExpression,
  LengthExpression, AppendStatement, PrependStatement, InsertStatement,
  RemoveItemStatement, RemoveValueStatement, UniqueListLiteral,
  DictionaryLiteral, DictGetExpression, DictSetStatement, MutationTarget,
  TypeAnnotation, ScalarTypeName,
  CharacterAccessExpression, LastCharacterExpression,
  SubstringExpression,
  ListSliceExpression,
  EndIndexSentinel,
  ReadFileLinesExpression, ReadFileStatement,
  ExpectStatement,
  FailStatement,
  ExitRepeatStatement, NextRepeatStatement,
  StructDeclaration, StructField,
  TypeAliasDeclaration,
  MakeStructExpression, FieldAccessExpression, StructWithExpression,
  SortStatement, MapExpression, FilterExpression, ReduceExpression,
} from './ast';
import { Instruction, InstructionKind, FunctionDef, BytecodeProgram } from './bytecode';
import { ChatterError, CompileWarning, SourceLocation } from './errors';
import { ChatterType, typesEqual, typeToString, typeCode, unmangleTypeName, substituteTypeVars, bindTypeVars, monomorphizedStructName } from './types';
export type { ChatterType } from './types';

export class CompileError extends ChatterError {
  constructor(message: string, location?: SourceLocation) {
    super(message, location);
    this.name = 'CompileError';
  }
}

function locOf(node: Located | undefined | null): SourceLocation | undefined {
  if (!node || node.line === undefined || node.col === undefined) return undefined;
  return { line: node.line, col: node.col, length: node.length, file: node.file };
}

function containsEndSentinel(expr: Expression | null | undefined): boolean {
  if (!expr) return false;
  switch (expr.type) {
    case 'EndIndexSentinel': return true;
    case 'BinaryExpression':
      return containsEndSentinel(expr.left) || containsEndSentinel(expr.right);
    case 'UnaryExpression':
      return containsEndSentinel(expr.operand);
    case 'CharacterAccessExpression':
    case 'ItemAccessExpression':
    case 'SubstringExpression':
    case 'ListSliceExpression':
      return false;
    default:
      return false;
  }
}

const elementHuman = typeToString;

function elementCode(t: ChatterType | null): ChatterType | null {
  return t;
}

interface StructInfo {
  mangled: string;
  fields: Array<{ name: string; type: ChatterType }>;
  exported: boolean;
  imported: boolean;
  mutable: boolean;
  typeVars?: string[];
  typeArgs?: ChatterType[];
  // If non-null, the mangled name of the formatter function for this struct.
  // Populated during pass 1d (local structs) or pass 1a (imported structs).
  formatterName?: string | null;
}

interface AliasInfo {
  mangled: string;
  // For local aliases, `body` is the unresolved annotation. For imported
  // aliases, `body` is null and `resolved` is pre-populated.
  body: TypeAnnotation | null;
  resolved: ChatterType | null;
  resolving: boolean;
  exported: boolean;
  imported: boolean;
  loc?: SourceLocation;
}

interface GenericFunctionInfo {
  localName: string;
  mangled: string;
  typeVars: string[];
  params: FunctionParam[];
  returnType: TypeAnnotation | null;
  body: Statement[];
  exported: boolean;
}

type BindingKind = 'constant' | 'var' | 'param' | 'loop';

interface BindingInfo {
  kind: BindingKind;
  type?: ChatterType;  // statically known type
}

interface ScopedBindingInfo extends BindingInfo {
  mangled: string;
}

// Lexical scope chain for block scoping. Each Scope has its own bindings map
// plus a parent pointer. Bindings in ancestor scopes are visible inward via
// `lookup` but cannot be shadowed (`declare` rejects names already visible).
// Each block-declared binding receives a possibly-mangled internal name so
// distinct sibling-scope bindings sharing a user-facing name never collide
// at runtime.
//
// `allMangledInFunction` tracks every internal name minted anywhere in the
// enclosing function (or module top-level for the root scope) and is shared
// by reference across all scopes that descend from the same root.
class Scope {
  parent: Scope | null;
  vars: Map<string, ScopedBindingInfo> = new Map();
  allMangledInFunction: Set<string>;
  // Top-level scopes feed module-mangling: every minted mangled name is also
  // added to `outerNamesSink` so the post-processor module-prefixes it.
  // Function-body scopes leave this null.
  outerNamesSink: Set<string> | null;

  constructor(parent: Scope | null, outerNamesSink: Set<string> | null = null) {
    this.parent = parent;
    if (parent) {
      this.allMangledInFunction = parent.allMangledInFunction;
      this.outerNamesSink = parent.outerNamesSink;
    } else {
      this.allMangledInFunction = new Set();
      this.outerNamesSink = outerNamesSink;
    }
  }

  hasInCurrent(name: string): boolean {
    return this.vars.has(name);
  }

  lookup(name: string): ScopedBindingInfo | null {
    for (let s: Scope | null = this; s !== null; s = s.parent) {
      const v = s.vars.get(name);
      if (v) return v;
    }
    return null;
  }

  // Walk only ancestor scopes (not current). Used to distinguish "shadow"
  // vs "duplicate" errors in declare().
  private lookupAncestors(name: string): ScopedBindingInfo | null {
    for (let s: Scope | null = this.parent; s !== null; s = s.parent) {
      const v = s.vars.get(name);
      if (v) return v;
    }
    return null;
  }

  declare(name: string, info: BindingInfo, currentLoc?: SourceLocation, extraOuterShadow?: boolean): string {
    if (this.vars.has(name)) {
      throw new CompileError(
        `Duplicate binding: '${name}' is already declared`,
        currentLoc,
      );
    }
    if (this.lookupAncestors(name) !== null || extraOuterShadow) {
      throw new CompileError(
        `Variable '${name}' shadows outer binding`,
        currentLoc,
      );
    }
    let mangled = name;
    let i = 1;
    while (this.allMangledInFunction.has(mangled)) {
      mangled = `${name}$${i++}`;
    }
    this.allMangledInFunction.add(mangled);
    if (this.outerNamesSink) this.outerNamesSink.add(mangled);
    this.vars.set(name, { ...info, mangled });
    return mangled;
  }
}

export interface ImportedFunction {
  mangled: string;
  signature: Array<{ name: string; label: string | null; type: ChatterType }>;
  returnType: ChatterType | null;
  paramNames: string[];
  typeVars?: string[];
  genericParams?: FunctionParam[];
  genericReturnType?: TypeAnnotation | null;
  genericBody?: Statement[];
}

export interface ImportedStruct {
  mangled: string;
  fields: Array<{ name: string; type: ChatterType }>;
  typeVars?: string[];
  mutable?: boolean;
  // If the home module attached a `format is` clause, this is the mangled
  // formatter function name (already present in the program's `functions`
  // map). Importers don't need to recompile it.
  formatterName?: string | null;
}

export interface ImportedAlias {
  // Aliases imported from another module are stored as the fully-expanded
  // ChatterType produced by the source module. Importers do not need to
  // re-walk the source's alias chain.
  mangled: string;          // <sourceModuleId>::<Name>
  resolved: ChatterType;
}

export interface ImportedConstant {
  mangled: string;          // <sourceModuleId>::<name> — the exporter's global
  type: ChatterType;        // always statically known (enforced at export)
}

export interface CompileOptions {
  moduleId?: string;
  imports?: Map<string, ImportedFunction>;
  constantImports?: Map<string, ImportedConstant>;
  structImports?: Map<string, ImportedStruct>;
  aliasImports?: Map<string, ImportedAlias>;
}

export interface CompiledModule {
  functions: Map<string, FunctionDef>;      // keyed by mangled names
  topLevel: Instruction[];                  // module top-level instructions
  exports: Map<string, ImportedFunction>;   // local name -> info (for loader)
  structExports: Map<string, ImportedStruct>;
  aliasExports: Map<string, ImportedAlias>;
  constantExports: Map<string, ImportedConstant>;
  // Map from mangled struct type name -> mangled formatter function name.
  // Populated for every struct (local or imported re-export) that has a
  // `format is EXPR` clause in its home module.
  structFormatters: Map<string, string>;
  warnings: CompileWarning[];
}

/**
 * Names reassigned by `change NAME to ...` anywhere inside `stmts`, including
 * nested if/repeat bodies, plus `__it__` if any statement updates `it`. Used
 * to drop optional narrowings that a loop body could invalidate on a later
 * iteration.
 */
function collectReplacedNames(
  stmts: readonly unknown[],
  isVoidFunction: (name: string) => boolean,
): Set<string> {
  const names = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { for (const n of node) visit(n); return; }
    if (node === null || typeof node !== 'object') return;
    const rec = node as Record<string, unknown>;
    if (rec.type === 'ChangeStatement' && typeof rec.name === 'string') names.add(rec.name);
    if (rec.type === 'CallStatement' && !isVoidFunction(rec.name as string)) names.add('__it__');
    if (rec.type === 'SortStatement' || rec.type === 'HofStatement' || rec.type === 'ReadFileStatement') names.add('__it__');
    for (const v of Object.values(rec)) visit(v);
  };
  visit(stmts);
  return names;
}

export class Compiler {
  private functions = new Map<string, FunctionDef>();
  // Per-function set of locally-bound mangled names (params + block-scope
  // locals + compiler temps). The post-processor consults this when rewriting
  // top-level binding names so it doesn't accidentally rewrite a function-local
  // that shadows a top-level binding (e.g. a param named `x` when the caller
  // also has top-level `x`).
  private functionLocals = new Map<string, Set<string>>();
  private functionSignatures = new Map<string, Array<{ name: string; label: string | null; type: ChatterType }>>();
  private functionReturnTypes = new Map<string, ChatterType | null>();  // null = void
  private functionMangled = new Map<string, string>();   // local name -> mangled
  private genericFunctions = new Map<string, GenericFunctionInfo>();
  private currentTypeVarSet = new Set<string>();
  private currentTypeVarBindings = new Map<string, ChatterType>();
  private isInsideGenericBody = false;
  private currentGenericBaseName: string | null = null;
  private inGenericValidation = false;
  private monomorphizedCache = new Set<string>();
  private outerBindings = new Set<string>();
  // Superset of `outerBindings`: also includes block-scoped top-level mangled
  // names (e.g. `a$1` for `constant a` declared inside an `if` branch at
  // module top level). Used solely by the post-processor to module-prefix
  // every top-level mangled name. Visibility checks (from inside a function
  // body) still use `outerBindings`, which holds only direct top-level user
  // bindings — block-scope top-level locals are NOT visible from elsewhere.
  private topLevelMangled = new Set<string>();
  private topLevelBindings: Scope | null = null;
  private tempCounter = 0;
  private currentFuncReturnType: ChatterType | null | undefined = undefined;  // undefined = top-level
  private currentFuncName: string | null = null;
  private locStack: (SourceLocation | undefined)[] = [];
  private moduleId: string | null = null;
  private imports: Map<string, ImportedFunction> = new Map();
  // Constants imported via `use NAME from "..."`, keyed by local name.
  private constantImports: Map<string, ImportedConstant> = new Map();
  private localFunctions = new Map<string, FunctionDeclaration>();
  private endLenTmpStack: string[] = [];
  // Struct registry: local name -> info (mangled, fields). Includes both
  // local declarations (resolved fully) and imported structs.
  private structs = new Map<string, StructInfo>();
  private localStructDecls = new Map<string, StructDeclaration & Located>();
  private structInstances = new Map<string, StructInfo>();

  // Type-alias registry: local name -> info. Includes both local declarations
  // (raw `body` field, resolved lazily during pass 1b with cycle detection)
  // and imported aliases (already expanded by the source module).
  private aliases = new Map<string, AliasInfo>();
  private localAliasDecls = new Map<string, TypeAliasDeclaration & Located>();

  // Loop control stack: each entry records pending JUMP instruction indices
  // that must be patched to the loop's continue / exit targets.
  private loopStack: Array<{
    continueJumps: number[];
    exitJumps: number[];
  }> = [];

  // Higher-order list operation context. The `it` and `accumulator` magic
  // names rebind to a synthesized local while compiling a HOF body. We push
  // on entering a HOF body and pop on exit. Nested HOFs are forbidden in v1.
  private hofItStack: Array<{ local: string; type: ChatterType | undefined }> = [];
  private hofAccStack: Array<{ local: string; type: ChatterType | undefined }> = [];
  private inHofBody = false;

  // Static type of `it` at the current point in the statement stream. Updated
  // after each statement that writes `it` (typed CALL, HOF statement form,
  // `the result of` host statements, `read file`). Reset to null at function
  // body entry and conservatively merged across if/else/repeat branches.
  // Outside a HOF body this is what `staticType(ItExpression)` returns.
  private currentItType: ChatterType | null = null;

  // ── Unused-binding / warning tracking ────────────────────────────────────
  // Warnings accumulated during compilation of this module.
  private warnings: CompileWarning[] = [];

  // All mangled binding names loaded anywhere in the module (top-level + all
  // function bodies). Used at end of module to detect unused imported names.
  private moduleUsedNames = new Set<string>();

  // All user-facing function names called anywhere in the module (unmangled).
  private calledFunctions = new Set<string>();

  // Per-function-body: set non-null during compileFuncDecl / compileGenericMonomorphization;
  // null while compiling module top-level code.
  private currentFuncDeclared: Map<string, { name: string; kind: BindingKind; loc?: SourceLocation }> | null = null;
  private currentFuncUsed: Set<string> | null = null;
  // Bindings declared directly in module top-level code (including inside
  // top-level if / repeat blocks). Checked against moduleUsedNames at the end
  // of the module, so a use inside any function body counts. Only populated
  // while `compilingTopLevel` is set and no function or generic body is
  // being compiled.
  private topLevelDeclared = new Map<string, { name: string; kind: BindingKind; loc?: SourceLocation }>();
  private compilingTopLevel = false;

  // Import locations: populated during pass 1 so we can emit a source location
  // on unused-import warnings.
  private importLocs = new Map<string, SourceLocation | undefined>();

  private narrowingStack: Map<string, ChatterType>[] = [new Map()];

  private currentNarrowings(): Map<string, ChatterType> {
    return this.narrowingStack[this.narrowingStack.length - 1];
  }

  // The top map is always a complete view (pushNarrowingScope copies the
  // enclosing map), so lookups and invalidation only touch it. Blocks that
  // end (if arms, loop bodies) reconcile their effect on the enclosing map
  // explicitly: compileIf intersects the exit paths, compileRepeat
  // pre-invalidates everything the body reassigns.
  private getNarrowedType(name: string): ChatterType | undefined {
    return this.currentNarrowings().get(name);
  }

  private trackDeclaration(name: string, mangled: string, kind: BindingKind, loc?: SourceLocation): void {
    if (name.startsWith('_')) return;
    if (this.currentFuncDeclared !== null) {
      this.currentFuncDeclared.set(mangled, { name, kind, loc });
    } else if (this.compilingTopLevel && !this.isInsideGenericBody) {
      this.topLevelDeclared.set(mangled, { name, kind, loc });
    }
  }

  private trackLoad(mangled: string): void {
    if (this.currentFuncUsed !== null) {
      this.currentFuncUsed.add(mangled);
    }
    this.moduleUsedNames.add(mangled);
  }

  private pushNarrowingScope(narrowings: Map<string, ChatterType>): void {
    const combined = new Map(this.currentNarrowings());
    for (const [k, v] of narrowings) combined.set(k, v);
    this.narrowingStack.push(combined);
  }

  private popNarrowingScope(): void {
    this.narrowingStack.pop();
  }

  private applyNarrowing(name: string, type: ChatterType): void {
    this.currentNarrowings().set(name, type);
  }

  private invalidateNarrowing(name: string): void {
    this.currentNarrowings().delete(name);
  }

  // Pops the stack top into `it`. Anything known about the previous value
  // (its type, and whether it was narrowed from an optional) is replaced.
  private storeIt(type: ChatterType | null, out: Instruction[]): void {
    this.emit(out, { op: 'STORE_IT' });
    this.currentItType = type;
    this.invalidateNarrowing('__it__');
  }

  // Rebinds `it` to an element (higher-order list ops) or a struct
  // (`format is`). A narrowing of the outer `it` says nothing about it.
  private pushHofIt(entry: { local: string; type: ChatterType | undefined }): void {
    this.hofItStack.push(entry);
    this.pushNarrowingScope(new Map());
    this.invalidateNarrowing('__it__');
  }

  private popHofIt(): void {
    this.popNarrowingScope();
    this.hofItStack.pop();
  }

  // Drops the narrowings of every name (and `it`) that a loop body replaces:
  // on a later iteration, or after the loop, it may hold a different value.
  private invalidateReplacedInLoop(stmt: RepeatStatement): void {
    const isVoid = (name: string): boolean => {
      const generic = this.genericFunctions.get(name);
      if (generic !== undefined) return !generic.returnType;
      return this.functionReturnTypes.get(name) === null;
    };
    for (const name of collectReplacedNames(stmt.body, isVoid)) this.invalidateNarrowing(name);
  }

  private mergeItTypes(types: (ChatterType | null)[]): ChatterType | null {
    if (types.length === 0) return null;
    const first = types[0];
    if (first === null) return null;
    for (let i = 1; i < types.length; i++) {
      const t = types[i];
      if (t === null) return null;
      if (!typesEqual(first, t)) return null;
    }
    return first;
  }

  private get currentLoc(): SourceLocation | undefined {
    return this.locStack[this.locStack.length - 1];
  }

  // `countsAsUse` is false for loads the compiler emits for its own
  // bookkeeping (e.g. a range loop's bound check and increment), which must
  // not make the loaded binding look used for unused-binding warnings.
  private emit(out: Instruction[], instr: InstructionKind, countsAsUse = true): void {
    const withLoc = instr as Instruction;
    if (withLoc.loc === undefined && this.currentLoc !== undefined) {
      Object.defineProperty(withLoc, 'loc', {
        value: this.currentLoc,
        enumerable: false,
        writable: true,
        configurable: true,
      });
    }
    out.push(withLoc);
    if (instr.op === 'LOAD' && countsAsUse) this.trackLoad(instr.name);
  }

  private freshName(tag: string): string {
    const prefix = this.moduleId ? `_rep_${this.moduleId}_` : '_rep_';
    return `${prefix}${tag}_${this.tempCounter++}`;
  }

  private mangleBinding(name: string): string {
    if (this.moduleId && this.topLevelMangled.has(name)) {
      return `${this.moduleId}::${name}`;
    }
    return name;
  }

  private mangleFunction(name: string): string {
    const imp = this.imports.get(name);
    if (imp) return imp.mangled;
    const local = this.functionMangled.get(name);
    if (local) return local;
    return name;
  }

  // Look up a binding in the lexical scope chain, falling back to the module
  // top-level scope if not found. Collection mutations (list/dict element
  // assignment, append/prepend/insert/remove, unique-list add/remove, dict
  // remove, compound assigns on item-of/value-of) operate on the underlying
  // aggregate through its reference, so they're allowed to target any visible
  // binding — including module-top-level `constant`s and `variable`s — from
  // inside a function body. (Bare-NAME `change`/arithmetic sugar on number
  // variables is still restricted to same-function scope; callers enforce
  // that separately.)
  private lookupBindingWithOuter(
    name: string,
    bindings: Scope,
  ): { info: ScopedBindingInfo; fromOuter: boolean } | null {
    const local = bindings.lookup(name);
    if (local) return { info: local, fromOuter: false };
    if (this.topLevelBindings && bindings !== this.topLevelBindings) {
      const top = this.topLevelBindings.lookup(name);
      if (top) return { info: top, fromOuter: true };
    }
    return null;
  }

  // Resolve a TypeAnnotation to a ChatterType using the struct + alias
  // registries. Throws CompileError for unknown names. Aliases are expanded
  // (both local and imported); cycle detection is handled in pass 1b so by
  // the time fromAnnotation runs in normal compilation flow, every local
  // alias has a non-null `resolved` field.
  private fromAnnotation(a: TypeAnnotation, loc?: SourceLocation): ChatterType {
    if (a.kind === 'optional') {
      const inner = this.fromAnnotation(a.element, loc);
      if (inner.kind === 'optional') throw new CompileError('redundant optional', loc ?? this.currentLoc);
      return { kind: 'optional', element: inner };
    }
    if (a.kind === 'scalar') return { kind: 'scalar', name: a.name };
    if (a.kind === 'struct' || a.kind === 'mutableStruct') {
      if (a.kind === 'struct') {
        const boundTypeVar = this.currentTypeVarBindings.get(a.name);
        if (boundTypeVar) return boundTypeVar;
        if (this.currentTypeVarSet.has(a.name)) {
          return { kind: 'typeVar', name: a.name };
        }
        const ali = this.aliases.get(a.name);
        if (ali) {
          if (ali.resolved) return ali.resolved;
          return this.resolveLocalAlias(a.name, [], loc);
        }
      }
      const info = this.structs.get(a.name);
      if (!info) {
        if (a.kind === 'struct' && /^[A-Z][A-Za-z0-9_]*$/.test(a.name)) {
          throw new CompileError(`unknown type variable '${a.name}'`, loc ?? this.currentLoc);
        }
        throw new CompileError(`unknown type '${a.name}'`, loc ?? this.currentLoc);
      }
      if (a.kind === 'mutableStruct') {
        throw new CompileError(
          `redundant 'mutable' at type reference; just write '${a.name}' — mutability comes from the declaration`,
          loc ?? this.currentLoc,
        );
      }
      const declaredTypeVars = info.typeVars ?? [];
      const typeArgs = a.typeArgs ?? [];
      if (typeArgs.length === 0) {
        if (declaredTypeVars.length > 0) {
          throw new CompileError(`generic struct '${a.name}' requires type arguments`, loc ?? this.currentLoc);
        }
        return { kind: info.mutable ? 'mutableStruct' : 'struct', mangled: info.mangled };
      }
      if (declaredTypeVars.length === 0) {
        throw new CompileError(`struct '${a.name}' is not generic`, loc ?? this.currentLoc);
      }
      if (typeArgs.length !== declaredTypeVars.length) {
        throw new CompileError(
          `generic struct '${a.name}' expects ${declaredTypeVars.length} type argument${declaredTypeVars.length === 1 ? '' : 's'}, got ${typeArgs.length}`,
          loc ?? this.currentLoc,
        );
      }
      const resolvedArgs = typeArgs.map(arg => this.fromAnnotation(arg, loc));
      return this.genericStructType(info, resolvedArgs);
    }
    if (a.kind === 'dict') {
      const keyType = this.fromAnnotation(a.keyType, loc);
      this.rejectInvalidDictKey(keyType, loc);
      return {
        kind: 'dict',
        keyType,
        valueType: this.fromAnnotation(a.valueType, loc),
      };
    }
    if (a.kind === 'uniqueList') {
      return { kind: 'uniqueList', element: this.fromAnnotation(a.element, loc) };
    }
    return { kind: 'list', element: this.fromAnnotation(a.element, loc) };
  }

  private rejectInvalidDictKey(keyType: ChatterType, loc?: SourceLocation): void {
    if (keyType.kind === 'optional') {
      throw new CompileError('dictionary keys cannot be optional', loc ?? this.currentLoc);
    }
    if (keyType.kind === 'mutableStruct') {
      throw new CompileError('dictionary keys cannot be mutable struct', loc ?? this.currentLoc);
    }
  }

  private elementAnnotationToCode(e: TypeAnnotation, loc?: SourceLocation): ChatterType {
    return this.fromAnnotation(e, loc);
  }


  /** Return true when a type contains an unbound generic type variable. */
  private typeContainsTypeVar(t: ChatterType): boolean {
    switch (t.kind) {
      case 'typeVar': return true;
      case 'list': return this.typeContainsTypeVar(t.element);
      case 'uniqueList': return this.typeContainsTypeVar(t.element);
      case 'dict': return this.typeContainsTypeVar(t.keyType) || this.typeContainsTypeVar(t.valueType);
      case 'struct':
      case 'mutableStruct': return (t.typeArgs ?? []).some(arg => this.typeContainsTypeVar(arg));
      case 'optional': return this.typeContainsTypeVar(t.element);
      case 'scalar': return false;
    }
  }

  /**
   * Re-check dictionary keys after generic substitution: a type variable used
   * as a key may have been bound to a type that keys cannot have.
   */
  private rejectInvalidDictKeysIn(t: ChatterType, loc?: SourceLocation): void {
    switch (t.kind) {
      case 'dict':
        this.rejectInvalidDictKey(t.keyType, loc);
        this.rejectInvalidDictKeysIn(t.keyType, loc);
        this.rejectInvalidDictKeysIn(t.valueType, loc);
        break;
      case 'list':
      case 'uniqueList':
      case 'optional':
        this.rejectInvalidDictKeysIn(t.element, loc);
        break;
      case 'struct':
      case 'mutableStruct':
        for (const arg of t.typeArgs ?? []) this.rejectInvalidDictKeysIn(arg, loc);
        break;
      case 'scalar':
      case 'typeVar':
        break;
    }
  }

  /** Build a struct ChatterType for a generic instantiation and cache concrete field metadata. */
  private genericStructType(info: StructInfo, typeArgs: ChatterType[]): ChatterType {
    const mangled = monomorphizedStructName(info.mangled, typeArgs);
    const result: ChatterType = { kind: info.mutable ? 'mutableStruct' : 'struct', mangled, genericBase: info.mangled, typeArgs };
    if (!this.typeContainsTypeVar(result) && !this.structInstances.has(mangled)) {
      const bindings = new Map<string, ChatterType>();
      (info.typeVars ?? []).forEach((tv, i) => bindings.set(tv, typeArgs[i]));
      const fields = info.fields.map(f => ({ name: f.name, type: substituteTypeVars(f.type, bindings) }));
      for (const f of fields) this.rejectInvalidDictKeysIn(f.type);
      this.structInstances.set(mangled, {
        ...info,
        mangled,
        fields,
        typeVars: [],
        typeArgs,
      });
    }
    return result;
  }

  /** Find either a nominal struct declaration or a cached generic instantiation by mangled name. */
  private structInfoForMangled(mangled: string): StructInfo | undefined {
    const inst = this.structInstances.get(mangled);
    if (inst) return inst;
    for (const v of this.structs.values()) if (v.mangled === mangled) return v;
    return undefined;
  }

  /** Resolve field metadata for a struct type, including generic templates with type-variable args. */
  private structInfoForType(t: Extract<ChatterType, { kind: 'struct' | 'mutableStruct' }>): StructInfo | undefined {
    const direct = this.structInfoForMangled(t.mangled);
    if (direct) return direct;
    if (!t.genericBase || !t.typeArgs) return undefined;
    let base: StructInfo | undefined;
    for (const v of this.structs.values()) {
      if (v.mangled === t.genericBase) { base = v; break; }
    }
    if (!base) return undefined;
    const bindings = new Map<string, ChatterType>();
    (base.typeVars ?? []).forEach((tv, i) => bindings.set(tv, t.typeArgs![i]));
    return {
      ...base,
      mangled: t.mangled,
      fields: base.fields.map(f => ({ name: f.name, type: substituteTypeVars(f.type, bindings) })),
      typeArgs: t.typeArgs,
    };
  }

  // Resolve `empty NAME` where NAME must be a type alias (or struct ref, which
  // will produce a friendlier error) that expands to a list / unique list /
  // dictionary type. Used by the compile and staticType dispatch for
  // EmptyAliasLiteral.
  private resolveEmptyAlias(name: string, loc?: SourceLocation): ChatterType {
    const t = this.fromAnnotation({ kind: 'struct', name } as TypeAnnotation, loc);
    if (t.kind !== 'list' && t.kind !== 'uniqueList' && t.kind !== 'dict' && t.kind !== 'optional') {
      throw new CompileError(
        `'empty ${name}' requires a list, unique list, dictionary, or optional type, but '${name}' is ${typeToString(t)}`,
        loc ?? this.currentLoc,
      );
    }
    return t;
  }

  // Resolve a local alias to a ChatterType, walking through alias-of-alias
  // chains and detecting cycles. Also enforces the v1 rule that an alias
  // body cannot reference an imported name.
  private resolveLocalAlias(localName: string, chain: string[], loc?: SourceLocation): ChatterType {
    const info = this.aliases.get(localName)!;
    if (info.resolved) return info.resolved;
    if (info.resolving) {
      const startIdx = chain.indexOf(localName);
      const cycle = startIdx >= 0
        ? chain.slice(startIdx).concat(localName)
        : chain.concat(localName);
      throw new CompileError(
        `circular type alias: ${cycle.join(' → ')}`,
        info.loc ?? loc ?? this.currentLoc,
      );
    }
    info.resolving = true;
    try {
      const t = this.expandAliasBody(info.body!, chain.concat(localName), info.loc);
      info.resolved = t;
      return t;
    } finally {
      info.resolving = false;
    }
  }

  // Walk an alias body. Local and imported struct/alias refs are all allowed.
  // Cycle detection lives in resolveLocalAlias.
  private expandAliasBody(a: TypeAnnotation, chain: string[], loc?: SourceLocation): ChatterType {
    if (a.kind === 'scalar') return { kind: 'scalar', name: a.name };
    if (a.kind === 'struct' || a.kind === 'mutableStruct') {
      const name = a.name;
      if (a.kind === 'struct' && this.aliases.has(name)) return this.resolveLocalAlias(name, chain, loc);
      const info = this.structs.get(name);
      if (!info) {
        throw new CompileError(`unknown type '${name}'`, loc ?? this.currentLoc);
      }
      if (a.kind === 'mutableStruct') {
        throw new CompileError(
          `redundant 'mutable' at type reference; just write '${name}' — mutability comes from the declaration`,
          loc ?? this.currentLoc,
        );
      }
      const typeArgs = a.typeArgs ?? [];
      if (typeArgs.length === 0) {
        if ((info.typeVars ?? []).length > 0) {
          throw new CompileError(`generic struct '${name}' requires type arguments`, loc ?? this.currentLoc);
        }
        return { kind: info.mutable ? 'mutableStruct' : 'struct', mangled: info.mangled };
      }
      if ((info.typeVars ?? []).length !== typeArgs.length) {
        throw new CompileError(`generic struct '${name}' expects ${(info.typeVars ?? []).length} type arguments, got ${typeArgs.length}`, loc ?? this.currentLoc);
      }
      return this.genericStructType(info, typeArgs.map(arg => this.expandAliasBody(arg, chain, loc)));
    }
    if (a.kind === 'dict') {
      const keyType = this.expandAliasBody(a.keyType, chain, loc);
      this.rejectInvalidDictKey(keyType, loc);
      return {
        kind: 'dict',
        keyType,
        valueType: this.expandAliasBody(a.valueType, chain, loc),
      };
    }
    if (a.kind === 'uniqueList') {
      return { kind: 'uniqueList', element: this.expandAliasBody(a.element, chain, loc) };
    }
    if (a.kind === 'optional') {
      return { kind: 'optional', element: this.expandAliasBody(a.element, chain, loc) };
    }
    return { kind: 'list', element: this.expandAliasBody(a.element, chain, loc) };
  }

  compile(program: Program): BytecodeProgram {
    const m = this.compileModule(program, {});
    return { functions: m.functions, main: m.topLevel, structFormatters: m.structFormatters, warnings: m.warnings };
  }

  compileModule(program: Program, opts: CompileOptions): CompiledModule {
    this.moduleId = opts.moduleId ?? null;
    this.imports = opts.imports ?? new Map();
    this.constantImports = opts.constantImports ?? new Map();
    this.warnings = [];
    this.moduleUsedNames = new Set();
    this.calledFunctions = new Set();
    this.currentFuncDeclared = null;
    this.currentFuncUsed = null;
    this.topLevelDeclared = new Map();
    this.compilingTopLevel = false;
    this.importLocs = new Map();
    const structImports = opts.structImports ?? new Map<string, ImportedStruct>();
    const aliasImports = opts.aliasImports ?? new Map<string, ImportedAlias>();

    // Record source locations for imported names (for unused-import warnings).
    for (const stmt of program.body) {
      if (stmt.type !== 'UseStatement') continue;
      for (const name of (stmt as any).names as string[]) {
        this.importLocs.set(name, locOf(stmt as any));
      }
    }

    // Pass 1a: register all structs (local + imported) and aliases (local +
    // imported) by local name. Imported entries first.
    for (const [localName, info] of structImports) {
      this.structs.set(localName, {
        mangled: info.mangled,
        fields: info.fields,
        exported: false,
        imported: true,
        mutable: info.mutable ?? false,
        typeVars: info.typeVars ?? [],
        formatterName: info.formatterName ?? null,
      });
    }
    for (const [localName, info] of aliasImports) {
      this.aliases.set(localName, {
        mangled: info.mangled,
        body: null,
        resolved: info.resolved,
        resolving: false,
        exported: false,
        imported: true,
      });
    }

    // Helper for collision checks across the unified namespace
    // (struct, alias, function, import).
    const checkCollision = (name: string, loc?: SourceLocation) => {
      if (this.structs.has(name) || this.aliases.has(name) || this.imports.has(name)
          || this.constantImports.has(name)) {
        throw new CompileError(
          `name '${name}' is already defined`,
          loc,
        );
      }
    };

    // Local struct declarations: collect names with mangled, fields filled later.
    for (const stmt of program.body) {
      if (stmt.type !== 'StructDeclaration') continue;
      if (this.structs.has(stmt.name) && this.structs.get(stmt.name)!.imported === false) {
        throw new CompileError(`duplicate struct name '${stmt.name}'`, locOf(stmt));
      }
      checkCollision(stmt.name, locOf(stmt));
      const mangled = this.moduleId ? `${this.moduleId}::${stmt.name}` : stmt.name;
      // Validate empty / duplicate fields here (don't need full type resolution).
      if (stmt.fields.length === 0) {
        throw new CompileError(
          `struct '${stmt.name}' must have at least one field`,
          locOf(stmt),
        );
      }
      const seen = new Set<string>();
      for (const f of stmt.fields) {
        if (seen.has(f.name)) {
          throw new CompileError(
            `duplicate field '${f.name}' in struct ${stmt.name}`,
            locOf(stmt),
          );
        }
        seen.add(f.name);
      }
      for (const tv of stmt.typeVars ?? []) {
        if (this.structs.has(tv) || this.aliases.has(tv) || this.imports.has(tv)) {
          throw new CompileError(`name '${tv}' is already defined`, locOf(stmt));
        }
      }
      this.structs.set(stmt.name, {
        mangled,
        fields: [],  // resolved next
        exported: stmt.exported,
        imported: false,
        mutable: stmt.mutable ?? false,
        typeVars: stmt.typeVars ?? [],
      });
      this.localStructDecls.set(stmt.name, stmt);
    }

    // Local type alias declarations: collect (raw bodies; resolved in pass 1a').
    for (const stmt of program.body) {
      if (stmt.type !== 'TypeAliasDeclaration') continue;
      checkCollision(stmt.name, locOf(stmt));
      const mangled = this.moduleId ? `${this.moduleId}::${stmt.name}` : stmt.name;
      this.aliases.set(stmt.name, {
        mangled,
        body: stmt.body,
        resolved: null,
        resolving: false,
        exported: stmt.exported,
        imported: false,
        loc: locOf(stmt),
      });
      this.localAliasDecls.set(stmt.name, stmt as TypeAliasDeclaration & Located);
    }

    // Pass 1a': resolve every local alias (DFS via resolveLocalAlias).
    // This populates `resolved` and detects cycles + import-name refs.
    for (const localName of this.localAliasDecls.keys()) {
      this.resolveLocalAlias(localName, []);
    }

    // Pass 1b: resolve each local struct's field types (forward refs OK now).
    for (const [localName, decl] of this.localStructDecls) {
      const info = this.structs.get(localName)!;
      const fields: Array<{ name: string; type: ChatterType }> = [];
      const prevTypeVarSet = this.currentTypeVarSet;
      this.currentTypeVarSet = new Set(decl.typeVars ?? []);
      try {
        for (const f of decl.fields) {
          const ft = this.fromAnnotation(f.fieldType, locOf(decl));
          fields.push({ name: f.name, type: ft });
        }
      } finally {
        this.currentTypeVarSet = prevTypeVarSet;
      }
      info.fields = fields;
    }

    // Pass 1c: cycle detection on local structs (DFS through struct fields
    // and struct elements inside list/uniqueList fields).
    {
      const WHITE = 0, GRAY = 1, BLACK = 2;
      const color = new Map<string, number>();
      const stack: string[] = [];
      const dfs = (mangled: string, friendlyChain: string[]): void => {
        const c = color.get(mangled) ?? WHITE;
        if (c === BLACK) return;
        if (c === GRAY) {
          // cycle
          const startIdx = friendlyChain.lastIndexOf(unmangleTypeName(mangled));
          const cycle = startIdx >= 0
            ? friendlyChain.slice(startIdx).concat(unmangleTypeName(mangled))
            : friendlyChain.concat(unmangleTypeName(mangled));
          throw new CompileError(
            `circular struct: ${cycle.join(' → ')}`,
          );
        }
        // Find local info by mangled name (only local matters for cycles).
        let local: StructInfo | undefined;
        for (const v of this.structs.values()) {
          if (v.mangled === mangled && !v.imported) { local = v; break; }
        }
        if (!local) { color.set(mangled, BLACK); return; }
        color.set(mangled, GRAY);
        stack.push(unmangleTypeName(mangled));
        const collectStructRefs = (t: ChatterType, out: string[]): void => {
          if (t.kind === 'struct' || t.kind === 'mutableStruct') {
            out.push(t.genericBase ?? t.mangled);
            for (const arg of t.typeArgs ?? []) collectStructRefs(arg, out);
          } else if (t.kind === 'list' || t.kind === 'uniqueList') collectStructRefs(t.element, out);
          else if (t.kind === 'optional') return;
          else if (t.kind === 'dict') {
            collectStructRefs(t.keyType, out);
            collectStructRefs(t.valueType, out);
          }
        };
        for (const f of local.fields) {
          const refs: string[] = [];
          collectStructRefs(f.type, refs);
          for (const next of refs) dfs(next, stack.slice());
        }
        stack.pop();
        color.set(mangled, BLACK);
      };
      for (const info of this.structs.values()) {
        if (info.imported) continue;
        dfs(info.mangled, []);
      }
    }

    // Seed signatures / returnTypes from imports (callable by local name).
    // Generic imports are stored separately and monomorphized at call sites.
    for (const [localName, info] of this.imports) {
      if (info.typeVars && info.typeVars.length > 0) {
        this.genericFunctions.set(localName, {
          localName,
          mangled: info.mangled,
          typeVars: info.typeVars,
          params: info.genericParams!,
          returnType: info.genericReturnType ?? null,
          body: info.genericBody!,
          exported: false,
        });
        this.functionMangled.set(localName, info.mangled);
      } else {
        this.functionSignatures.set(localName, info.signature);
        this.functionReturnTypes.set(localName, info.returnType);
      }
    }

    // First pass: collect local function signatures, return types, outer bindings
    for (const stmt of program.body) {
      if (stmt.type === 'FunctionDeclaration') {
        if (this.imports.has(stmt.name) || this.structs.has(stmt.name) || this.aliases.has(stmt.name)
            || this.constantImports.has(stmt.name)) {
          throw new CompileError(
            `name '${stmt.name}' is already defined`,
            locOf(stmt),
          );
        }
        const mangled = this.moduleId ? `${this.moduleId}::${stmt.name}` : stmt.name;
        if (stmt.typeVars && stmt.typeVars.length > 0) {
          for (const tv of stmt.typeVars) {
            if (this.structs.has(tv) || this.aliases.has(tv) || this.imports.has(tv) || this.functionMangled.has(tv)) {
              throw new CompileError(`name '${tv}' is already defined`, locOf(stmt));
            }
          }
          this.genericFunctions.set(stmt.name, {
            localName: stmt.name,
            mangled,
            typeVars: stmt.typeVars,
            params: stmt.params,
            returnType: stmt.returnType,
            body: stmt.body,
            exported: stmt.exported,
          });
          this.functionMangled.set(stmt.name, mangled);
          this.localFunctions.set(stmt.name, stmt);
        } else {
          this.functionSignatures.set(
            stmt.name,
            stmt.params.map(p => ({ name: p.name, label: p.label, type: this.fromAnnotation(p.paramType, locOf(stmt)) })),
          );
          this.functionReturnTypes.set(
            stmt.name,
            stmt.returnType === null ? null : this.fromAnnotation(stmt.returnType, locOf(stmt)),
          );
          this.functionMangled.set(stmt.name, mangled);
          this.localFunctions.set(stmt.name, stmt);
        }
      }
      if (stmt.type === 'ConstantDeclaration' || stmt.type === 'VarDeclaration') {
        if (this.constantImports.has(stmt.name)) {
          throw new CompileError(`name '${stmt.name}' is already defined`, locOf(stmt as any));
        }
        this.outerBindings.add(stmt.name);
        this.topLevelMangled.add(stmt.name);
      }
    }
    // Imported constants are visible module-wide (top level and inside
    // function bodies) exactly like local top-level constants.
    for (const name of this.constantImports.keys()) this.outerBindings.add(name);

    for (const decl of this.localFunctions.values()) {
      if (decl.typeVars && decl.typeVars.length > 0) {
        this.validateGenericFunction(decl);
      }
    }

    const topLevel: Instruction[] = [];
    // Top-level scope feeds `topLevelMangled` (a superset of outerBindings)
    // as block-mangled names are minted at module top level, so the
    // post-processor module-prefixes them and they don't collide with
    // identically-named block-scoped bindings in other modules.
    const bindings: Scope = new Scope(null, this.topLevelMangled);
    this.topLevelBindings = bindings;
    // Bind imported constants under their local name. The post-processor
    // (`rewriteInstrs`) redirects that name to the exporter's global.
    for (const [name, info] of this.constantImports) {
      bindings.vars.set(name, { kind: 'constant', type: info.type, mangled: name });
      bindings.allMangledInFunction.add(name);
    }

    // Pass 1d: compile format thunks for every local struct with a
    // `format is EXPR` clause. Each thunk is a synthetic single-param
    // function (`it` of struct type) whose body is the expression followed
    // by RETURN. Registered in `this.functions` under name
    // `<mangledStructType>::__format__`. Static type of the body must be
    // `string` when statically known (pass-through otherwise).
    for (const [localName, decl] of this.localStructDecls) {
      if (!decl.formatExpr) continue;
      const info = this.structs.get(localName)!;
      this.compileFormatThunk(localName, info, decl.formatExpr, locOf(decl));
    }

    this.compilingTopLevel = true;
    try {
      for (const stmt of program.body) {
        if (stmt.type === 'UseStatement') continue;
        if (stmt.type === 'StructDeclaration') continue;  // already processed in pass 1
        if (stmt.type === 'TypeAliasDeclaration') continue;  // pure compile-time
        this.compileStatement(stmt, topLevel, bindings);
      }
    } finally {
      this.compilingTopLevel = false;
    }

    // Post-process: apply mangling to binding names (outer) and function-call names
    const rewriteInstrs = (instrs: Instruction[], skip: Set<string> | null) => {
      for (const i of instrs) {
        if (i.op === 'LOAD' || i.op === 'STORE' || i.op === 'STORE_VAR' || i.op === 'DELETE') {
          if (skip && skip.has(i.name)) continue;
          const importedConst = this.constantImports.get(i.name);
          if (importedConst) { i.name = importedConst.mangled; continue; }
          i.name = this.mangleBinding(i.name);
        } else if (i.op === 'CALL') {
          i.name = this.mangleFunction(i.name);
        }
      }
    };
    rewriteInstrs(topLevel, null);
    for (const [mangledName, fdef] of this.functions) {
      rewriteInstrs(fdef.instructions, this.functionLocals.get(mangledName) ?? null);
    }

    // Slot-allocation pass: within each function body, rewrite name-based
    // local accesses to slot-indexed variants. A name is treated as a
    // function-local slot iff it appears in the function's own
    // `functionLocals` set (params + block-scope locals), OR it isn't a
    // module-top-level binding and isn't a mangled global (compiler temps
    // from `freshName` fall in the latter bucket). This handles the case
    // where a function param shadows a same-named top-level binding.
    for (const [mangledName, fdef] of this.functions) {
      const localSet = this.functionLocals.get(mangledName) ?? new Set<string>();
      const isLocal = (n: string): boolean => {
        if (localSet.has(n)) return true;
        if (n.indexOf('::') >= 0) return false;
        if (this.topLevelMangled.has(n)) return false;
        return true;
      };
      const slotOf = new Map<string, number>();
      for (const p of fdef.params) {
        if (!slotOf.has(p)) slotOf.set(p, slotOf.size);
      }
      const instrs = fdef.instructions;
      for (let idx = 0; idx < instrs.length; idx++) {
        const i = instrs[idx];
        if (i.op === 'LOAD' && isLocal(i.name)) {
          let s = slotOf.get(i.name);
          if (s === undefined) { s = slotOf.size; slotOf.set(i.name, s); }
          instrs[idx] = { op: 'LOAD_SLOT', slot: s, name: i.name, loc: i.loc };
        } else if (i.op === 'STORE' && isLocal(i.name)) {
          let s = slotOf.get(i.name);
          if (s === undefined) { s = slotOf.size; slotOf.set(i.name, s); }
          instrs[idx] = { op: 'STORE_SLOT', slot: s, loc: i.loc };
        } else if (i.op === 'STORE_VAR' && isLocal(i.name)) {
          let s = slotOf.get(i.name);
          if (s === undefined) { s = slotOf.size; slotOf.set(i.name, s); }
          instrs[idx] = { op: 'STORE_VAR_SLOT', slot: s, name: i.name, loc: i.loc };
        } else if (i.op === 'DELETE' && isLocal(i.name)) {
          let s = slotOf.get(i.name);
          if (s === undefined) { s = slotOf.size; slotOf.set(i.name, s); }
          instrs[idx] = { op: 'DELETE_SLOT', slot: s, loc: i.loc };
        }
      }
      fdef.slotCount = slotOf.size;
    }

    // Build exports table
    const exports = new Map<string, ImportedFunction>();
    for (const [localName, decl] of this.localFunctions) {
      if (!decl.exported) continue;
      const genInfo = this.genericFunctions.get(localName);
      if (genInfo) {
        exports.set(localName, {
          mangled: genInfo.mangled,
          signature: [],
          returnType: null,
          paramNames: genInfo.params.map(p => p.name),
          typeVars: genInfo.typeVars,
          genericParams: genInfo.params,
          genericReturnType: genInfo.returnType,
          genericBody: genInfo.body,
        });
      } else {
        exports.set(localName, {
          mangled: this.functionMangled.get(localName)!,
          signature: this.functionSignatures.get(localName)!,
          returnType: this.functionReturnTypes.get(localName)!,
          paramNames: decl.params.map(p => p.name),
        });
      }
    }

    const structExports = new Map<string, ImportedStruct>();
    for (const [localName, info] of this.structs) {
      if (info.imported || !info.exported) continue;
      structExports.set(localName, {
        mangled: info.mangled,
        fields: info.fields,
        typeVars: info.typeVars ?? [],
        mutable: info.mutable,
        formatterName: info.formatterName ?? null,
      });
    }

    const aliasExports = new Map<string, ImportedAlias>();
    for (const [localName, info] of this.aliases) {
      if (info.imported || !info.exported) continue;
      aliasExports.set(localName, {
        mangled: info.mangled,
        resolved: info.resolved!,
      });
    }

    // Exported constants: direct module-top-level `export constant`s. Their
    // static type must be known so importers get full compile-time checking.
    const constantExports = new Map<string, ImportedConstant>();
    for (const stmt of program.body) {
      if (stmt.type !== 'ConstantDeclaration' || !stmt.exported) continue;
      const info = bindings.lookup(stmt.name);
      if (!info || !info.type) {
        throw new CompileError(
          `exported constant '${stmt.name}' must have a type known at compile time`,
          locOf(stmt as any),
        );
      }
      constantExports.set(stmt.name, {
        mangled: this.moduleId ? `${this.moduleId}::${info.mangled}` : info.mangled,
        type: info.type,
      });
    }

    // Build the per-module structFormatters map. Includes both local structs
    // (whose formatters were just compiled into `this.functions`) and
    // imported structs that carry a formatterName from their home module.
    // Both flavors contribute so the loader can pass a single map through.
    const structFormatters = new Map<string, string>();
    for (const info of this.structs.values()) {
      if (info.formatterName) {
        structFormatters.set(info.mangled, info.formatterName);
      }
    }

    // Module-level warnings: unused top-level bindings (exported constants
    // are used by importers, so they are never tracked).
    for (const [mangled, info] of this.topLevelDeclared) {
      if (!this.moduleUsedNames.has(mangled)) {
        const kindLabel = info.kind === 'loop' ? 'loop variable' : info.kind === 'var' ? 'variable' : info.kind;
        this.warnings.push(new CompileWarning(`unused ${kindLabel} '${info.name}'`, info.loc));
      }
    }

    // Module-level warnings: unused non-exported functions
    for (const [name, decl] of this.localFunctions) {
      if (!decl.exported && !name.startsWith('_') && !name.startsWith('__')
          && !this.calledFunctions.has(name)) {
        this.warnings.push(new CompileWarning(`unused function '${name}'`, locOf(decl as any)));
      }
    }

    // Module-level warnings: unused imported function names
    for (const [localName] of this.imports) {
      if (!localName.startsWith('_') && !this.calledFunctions.has(localName)) {
        this.warnings.push(new CompileWarning(
          `unused import '${localName}'`,
          this.importLocs.get(localName),
        ));
      }
    }

    // Module-level warnings: unused imported constants
    for (const [localName] of this.constantImports) {
      if (!localName.startsWith('_') && !this.moduleUsedNames.has(localName)) {
        this.warnings.push(new CompileWarning(
          `unused import '${localName}'`,
          this.importLocs.get(localName),
        ));
      }
    }

    // Sort warnings by line number for deterministic output
    this.warnings.sort((a, b) => (a.location?.line ?? 0) - (b.location?.line ?? 0));

    return { functions: this.functions, topLevel, exports, structExports, aliasExports, constantExports, structFormatters, warnings: this.warnings };
  }

  // Compile a `format is EXPR` clause as a synthetic FunctionDef. `it` is the
  // sole param (struct value); the body is the user expression followed by
  // RETURN. The thunk lives in `this.functions` like any other function,
  // sees the home module's top-level bindings, and is invoked directly by
  // the VM's formatValue (not via the CALL opcode).
  private compileFormatThunk(
    localName: string,
    info: StructInfo,
    formatExpr: Expression,
    declLoc: SourceLocation | undefined,
  ): void {
    const structType: ChatterType = { kind: info.mutable ? 'mutableStruct' : 'struct', mangled: info.mangled };
    const thunkName = `${info.mangled}::__format__`;
    info.formatterName = thunkName;

    const instructions: Instruction[] = [];
    const funcDef: FunctionDef = { name: thunkName, params: ['it'], instructions };
    this.functions.set(thunkName, funcDef);

    // Set up compiler state mimicking a typed function body that returns string.
    const funcBindings: Scope = new Scope(null, null);
    const prevReturnType = this.currentFuncReturnType;
    const prevFuncName = this.currentFuncName;
    this.currentFuncReturnType = { kind: 'scalar', name: 'string' };
    this.currentFuncName = `${localName}.__format__`;

    // Push `it` onto hofItStack so ItExpression compiles to LOAD `it`
    // (the param local) and staticType resolves `it` to the struct type.
    this.pushHofIt({ local: 'it', type: structType });
    this.locStack.push(declLoc);
    try {
      // Static type check on the body. Must be `string` if knowable.
      const bt = this.staticType(formatExpr, funcBindings);
      if (bt !== null) {
        if (!(bt.kind === 'scalar' && bt.name === 'string')) {
          throw new CompileError(
            `'format is' body must produce a string, got ${typeToString(bt)}`,
            declLoc,
          );
        }
      }
      this.compileExpr(formatExpr, instructions, funcBindings);
      // Defensive runtime check: enforce string if static type was unknown.
      if (bt === null) {
        this.emit(instructions, {
          op: 'CHECK_TYPE',
          expected: 'string',
          context: `'format is' body must produce a string`,
        });
      }
      this.emit(instructions, { op: 'RETURN' });
    } finally {
      this.popHofIt();
      this.locStack.pop();
      this.currentFuncReturnType = prevReturnType;
      this.currentFuncName = prevFuncName;
    }

    // Track the param `it` as a function local so the post-processor's
    // binding-mangling step doesn't rewrite LOAD/STORE for it.
    this.functionLocals.set(thunkName, new Set(['it', ...funcBindings.allMangledInFunction]));
  }

  private compileStatement(
    stmt: Statement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    this.locStack.push(locOf(stmt) ?? this.currentLoc);
    try {
      this.compileStatementInner(stmt, out, bindings);
    } finally {
      this.locStack.pop();
    }
  }

  private compileStatementInner(
    stmt: Statement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    switch (stmt.type) {
      case 'SayStatement':
        this.compileSay(stmt, out, bindings);
        break;
      case 'ConstantDeclaration':
        this.compileSet(stmt, out, bindings);
        break;
      case 'VarDeclaration':
        this.compileVarDecl(stmt, out, bindings);
        break;
      case 'ChangeStatement':
        this.compileChange(stmt, out, bindings);
        break;
      case 'ChangeItemStatement':
        this.compileChangeItem(stmt, out, bindings);
        break;
      case 'ChangeFieldStatement':
        this.compileChangeField(stmt, out, bindings);
        break;
      case 'DictSetStatement':
        this.compileDictSet(stmt, out, bindings);
        break;
      case 'CompoundAssignStatement':
        this.compileCompoundAssign(stmt, out, bindings);
        break;
      case 'FunctionDeclaration':
        this.compileFuncDecl(stmt);
        break;
      case 'CallStatement': {
        const genInfo = this.genericFunctions.get(stmt.name);
        if (genInfo !== undefined) {
          const rt = this.compileGenericCallStmt(stmt, genInfo, out, bindings);
          if (rt === null) {
            this.emit(out, { op: 'DROP' });
          } else {
            this.storeIt(rt, out);
          }
        } else {
          this.compileCallStmt(stmt, out, bindings);
          const rt = this.functionReturnTypes.get(stmt.name);
          if (rt === null) {
            // Void call: discard the implicit 0 returned by the callee. Does NOT update `it`.
            this.emit(out, { op: 'DROP' });
          } else {
            this.storeIt(rt ?? null, out);
          }
        }
        break;
      }
      case 'ReturnStatement':
        this.compileReturn(stmt, out, bindings);
        break;
      case 'IfStatement':
        this.compileIf(stmt, out, bindings);
        break;
      case 'RepeatStatement': {
        // Loop body may run zero times → merge the pre-loop `it` type with
        // whatever the body ends with.
        const itTypeBefore = this.currentItType;
        // A variable reassigned anywhere in the loop body may hold a
        // different value on the next iteration or after the loop, so a
        // narrowing proven before the loop can't be trusted in the condition,
        // the body, or after it. compileRepeat drops it once the header
        // expressions that run only once (count, bounds, list) are compiled;
        // it is dropped again here, in the enclosing map, after the loop.
        // The loop body may run zero times, so narrowings it establishes
        // must not outlive it.
        this.pushNarrowingScope(new Map());
        try {
          this.compileRepeat(stmt, out, bindings);
        } finally {
          this.popNarrowingScope();
        }
        this.invalidateReplacedInLoop(stmt);
        this.currentItType = this.mergeItTypes([itTypeBefore, this.currentItType]);
        break;
      }
      case 'AppendStatement':
        this.compileAppend(stmt, out, bindings);
        break;
      case 'PrependStatement':
        this.compilePrepend(stmt, out, bindings);
        break;
      case 'InsertStatement':
        this.compileInsert(stmt, out, bindings);
        break;
      case 'RemoveItemStatement':
        this.compileRemove(stmt, out, bindings);
        break;
      case 'RemoveValueStatement':
        this.compileRemoveValue(stmt, out, bindings);
        break;
      case 'ReadFileStatement':
        this.compileReadFileStatement(stmt, out, bindings);
        break;
      case 'ExpectStatement':
        this.compileExpect(stmt, out, bindings);
        break;
      case 'FailStatement':
        this.compileFail(stmt, out, bindings);
        break;
      case 'UseStatement':
        // Module system handled at loader level; nothing to emit here.
        break;
      case 'ExitRepeatStatement': {
        if (this.loopStack.length === 0) {
          throw new CompileError(
            `'exit repeat' outside of a repeat loop`,
            this.currentLoc,
          );
        }
        const frame = this.loopStack[this.loopStack.length - 1];
        const idx = out.length;
        this.emit(out, { op: 'JUMP', target: -1 });
        frame.exitJumps.push(idx);
        break;
      }
      case 'NextRepeatStatement': {
        if (this.loopStack.length === 0) {
          throw new CompileError(
            `'next repeat' outside of a repeat loop`,
            this.currentLoc,
          );
        }
        const frame = this.loopStack[this.loopStack.length - 1];
        const idx = out.length;
        this.emit(out, { op: 'JUMP', target: -1 });
        frame.continueJumps.push(idx);
        break;
      }
      case 'SortStatement':
        this.compileSort(stmt, out, bindings);
        break;
      case 'HofStatement': {
        // Compute static result type before compiling so we can update
        // `currentItType` precisely without re-walking.
        const resultType = this.staticType(stmt.expr, bindings);
        this.compileExpr(stmt.expr, out, bindings);
        this.storeIt(resultType, out);
        break;
      }
    }
  }

  private compileExpect(
    stmt: ExpectStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    // Static type check on predicate (skip when unknown).
    const pt = this.staticType(stmt.expression, bindings);
    if (pt && !(pt.kind === 'scalar' && pt.name === 'boolean')) {
      throw new CompileError(
        `expect requires a boolean, got ${typeToString(pt)}`,
      this.currentLoc);
    }

    if (stmt.messages.length === 0) {
      this.compileExpr(stmt.expression, out, bindings);
      this.emit(out, { op: 'EXPECT', source: stmt.source });
      const narrowing = this.detectOptionalNoneCheck(stmt.expression, bindings);
      if (narrowing && !narrowing.isNoneCheck) this.applyNarrowing(narrowing.name, narrowing.innerType);
      return;
    }

    // Emitted shape (message items evaluated lazily, only on failure):
    //   <eval predicate>
    //   EXPECT_BOOL_CHECK         ; throws "expect requires a boolean, got X" if non-bool; peeks
    //   JUMP_IF_FALSE L_fail      ; pops; branch if false
    //   JUMP L_end
    // L_fail:
    //   <eval item 1> ... <eval item N>   ; any types, left to right
    //   EXPECT_FAIL_MULTI { count: N }    ; formats like SAY_MULTI, throws "expect failed: <joined>"
    // L_end:
    this.compileExpr(stmt.expression, out, bindings);
    this.emit(out, { op: 'EXPECT_BOOL_CHECK' });
    const jmpFail = out.length;
    this.emit(out, { op: 'JUMP_IF_FALSE', target: -1 });
    const jmpEnd = out.length;
    this.emit(out, { op: 'JUMP', target: -1 });
    const failLabel = out.length;
    for (const m of stmt.messages) {
      this.compileExpr(m, out, bindings);
    }
    this.emit(out, { op: 'EXPECT_FAIL_MULTI', count: stmt.messages.length });
    const endLabel = out.length;
    (out[jmpFail] as any).target = failLabel;
    (out[jmpEnd] as any).target = endLabel;
    const narrowing = this.detectOptionalNoneCheck(stmt.expression, bindings);
    if (narrowing && !narrowing.isNoneCheck) this.applyNarrowing(narrowing.name, narrowing.innerType);
  }

  private compileFail(
    stmt: FailStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    // Items evaluated left to right, any type; formatted like SAY_MULTI.
    for (const m of stmt.messages) {
      this.compileExpr(m, out, bindings);
    }
    this.emit(out, { op: 'FAIL_MULTI', count: stmt.messages.length });
  }

  private compileReadFileStatement(
    stmt: ReadFileStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const pt = this.staticType(stmt.path, bindings);
    if (pt && !(pt.kind === 'scalar' && pt.name === 'string')) {
      throw new CompileError(
        `'read file' requires a string path, got ${typeToString(pt)}`,
      this.currentLoc);
    }
    this.compileExpr(stmt.path, out, bindings);
    this.emit(out, { op: 'READ_FILE_LINES' });
    this.storeIt({ kind: 'list', element: { kind: 'scalar', name: 'string' } }, out);
  }

  private compileSay(
    stmt: SayStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    if (stmt.expressions.length === 1) {
      this.compileExpr(stmt.expressions[0], out, bindings);
      this.emit(out, { op: 'SAY' });
      return;
    }
    for (const expr of stmt.expressions) {
      this.compileExpr(expr, out, bindings);
    }
    this.emit(out, { op: 'SAY_MULTI', count: stmt.expressions.length });
  }

  private compilePrecall(
    precall: CallStatement,
    out: Instruction[],
    bindings: Scope,
  ): ChatterType {
    const genInfo = this.genericFunctions.get(precall.name);
    if (genInfo !== undefined) {
      if (!genInfo.returnType) {
        throw new CompileError(
          `'the result of' requires a typed function, but '${precall.name}' is void`,
          this.currentLoc,
        );
      }
      const rt = this.compileGenericCallStmt(precall, genInfo, out, bindings);
      if (rt === null) {
        throw new CompileError(
          `'the result of' requires a typed function, but '${precall.name}' is void`,
          this.currentLoc,
        );
      }
      this.storeIt(rt, out);
      return rt;
    }
    if (!this.functionReturnTypes.has(precall.name)) {
      throw new CompileError(
        `'the result of' refers to unknown function '${precall.name}'`,
        this.currentLoc,
      );
    }
    const rt = this.functionReturnTypes.get(precall.name);
    if (rt === null || rt === undefined) {
      throw new CompileError(
        `'the result of' requires a typed function, but '${precall.name}' is void`,
        this.currentLoc,
      );
    }
    this.compileCallStmt(precall, out, bindings);
    this.storeIt(rt, out);
    return rt;
  }

  // Validate a HOF body/predicate/start/key slot when filled via `the result of`.
  // The slot's value is a CallStatement only when produced by `tryConsumeTheResultOf`
  // (parser only allows this in statement-form HOFs and `sort by`). Surface a clear
  // error early so the caller gets `void function ...` wording instead of the
  // generic "cannot determine static type" path.
  private validateHofResultOfSlot(slot: Expression | undefined): void {
    if (!slot || slot.type !== 'CallStatement') return;
    const call = slot as CallStatement;
    const genInfo = this.genericFunctions.get(call.name);
    if (genInfo !== undefined) {
      if (!genInfo.returnType) {
        throw new CompileError(
          `'the result of' requires a typed function, but '${call.name}' is void`,
          this.currentLoc,
        );
      }
      return;
    }
    if (!this.functionReturnTypes.has(call.name)) {
      throw new CompileError(
        `'the result of' refers to unknown function '${call.name}'`,
        this.currentLoc,
      );
    }
    const rt = this.functionReturnTypes.get(call.name);
    if (rt === null || rt === undefined) {
      throw new CompileError(
        `'the result of' requires a typed function, but '${call.name}' is void`,
        this.currentLoc,
      );
    }
  }

  /** The `optional T` type of an explicit `empty optional T`; null for bare `none`. */
  private explicitNoneType(expr: Expression): ChatterType | null {
    if (expr.type !== 'NoneLiteral' || !expr.optionalType) return null;
    return this.fromAnnotation(expr.optionalType, (expr as any).loc);
  }

  private canAssignToExpected(expected: ChatterType, actual: ChatterType | null, expr: Expression): boolean {
    if (expr.type === 'NoneLiteral') {
      const explicit = this.explicitNoneType(expr);
      return explicit ? typesEqual(expected, explicit) : expected.kind === 'optional';
    }
    if (actual === null) return true;
    return typesEqual(expected, actual) || (expected.kind === 'optional' && typesEqual(expected.element, actual));
  }

  private compileExprWithExpected(expr: Expression, expected: ChatterType, out: Instruction[], bindings: Scope): void {
    const actual = this.staticType(expr, bindings);
    if (expr.type === 'NoneLiteral' && !expr.optionalType && expected.kind !== 'optional') {
      throw new CompileError("cannot infer type of none — give it a type with 'empty optional T' (e.g. 'empty optional number')", this.currentLoc);
    }
    if (!this.canAssignToExpected(expected, actual, expr)) {
      throw new CompileError(`Type mismatch: expected ${typeToString(expected)}, got ${actual ? typeToString(actual) : 'unknown'}`, this.currentLoc);
    }
    if (expr.type === 'NoneLiteral') {
      if (expected.kind !== 'optional') {
        throw new CompileError("cannot infer type of none — give it a type with 'empty optional T' (e.g. 'empty optional number')", this.currentLoc);
      }
      this.emit(out, { op: 'PUSH_NONE', element: expected.element });
      return;
    }
    this.compileExpr(expr, out, bindings);
    if (expected.kind === 'optional' && actual !== null && typesEqual(expected.element, actual)) {
      this.emit(out, { op: 'WRAP_OPTIONAL' });
    }
  }

  private assignmentTypeError(context: string, expected: ChatterType, actual: ChatterType): CompileError {
    return new CompileError(`${context}: expected ${typeToString(expected)}, got ${typeToString(actual)}`, this.currentLoc);
  }

  private mergeLiteralElementType(existing: ChatterType | null, next: ChatterType, context: string): ChatterType {
    if (existing === null) return next;
    if (typesEqual(existing, next)) return existing;
    if (existing.kind === 'optional' && typesEqual(existing.element, next)) return existing;
    if (next.kind === 'optional' && typesEqual(next.element, existing)) return next;
    throw new CompileError(
      `Type mismatch in ${context}: mixed element types (${elementHuman(existing)} and ${elementHuman(next)})`,
      this.currentLoc,
    );
  }

  private rawOptionalTypeForNarrowing(expr: Expression, bindings: Scope): ChatterType | null {
    if (expr.type === 'IdentifierExpression') {
      const info = bindings.lookup(expr.name);
      if (info) return info.type ?? null;
      if (this.topLevelBindings && bindings !== this.topLevelBindings) {
        const top = this.topLevelBindings.lookup(expr.name);
        if (top) return top.type ?? null;
      }
      return null;
    }
    if (expr.type === 'ItExpression') {
      if (this.hofItStack.length > 0) return this.hofItStack[this.hofItStack.length - 1].type ?? null;
      return this.currentItType;
    }
    return this.staticType(expr, bindings);
  }

  /**
   * Optionals proven present whenever `cond` evaluates to true: a bare
   * `x is not none`, or any such check among the operands of an `and` chain
   * (`x is not none and P`, `P and x is not none and Q`, ...).
   */
  private narrowingsWhenTrue(cond: Expression, bindings: Scope): Map<string, ChatterType> {
    const result = new Map<string, ChatterType>();
    const visit = (e: Expression): void => {
      if (e.type === 'BinaryExpression' && e.operator === 'and') {
        visit(e.left);
        visit(e.right);
        return;
      }
      const d = this.detectOptionalNoneCheck(e, bindings);
      if (d && !d.isNoneCheck) result.set(d.name, d.innerType);
    };
    visit(cond);
    return result;
  }

  private detectOptionalNoneCheck(cond: Expression, bindings: Scope): { name: string; isNoneCheck: boolean; innerType: ChatterType } | null {
    if (cond.type !== 'BinaryExpression') return null;
    if (cond.operator !== '==' && cond.operator !== '!=') return null;
    const isNoneCheck = cond.operator === '==';
    let varExpr: Expression | null = null;
    if (cond.right.type === 'NoneLiteral') varExpr = cond.left;
    else if (cond.left.type === 'NoneLiteral') varExpr = cond.right;
    if (!varExpr) return null;
    let name: string;
    if (varExpr.type === 'IdentifierExpression') name = varExpr.name;
    else if (varExpr.type === 'ItExpression') name = '__it__';
    else return null;
    const st = this.rawOptionalTypeForNarrowing(varExpr, bindings);
    if (!st || st.kind !== 'optional') return null;
    return { name, isNoneCheck, innerType: st.element };
  }

  private compileSet(
    stmt: ConstantDeclaration,
    out: Instruction[],
    bindings: Scope,
  ): void {
    if (stmt.exported && bindings !== this.topLevelBindings) {
      throw new CompileError(`'export constant' may only appear at module top level`, this.currentLoc);
    }
    // Determine type first, then declare (declare may throw shadow/dup error).
    if (stmt.precall) {
      const rt = this.compilePrecall(stmt.precall, out, bindings);
      this.compileExpr(stmt.value, out, bindings);
      const mangled = bindings.declare(stmt.name, { kind: 'constant', type: rt }, this.currentLoc,
        bindings !== this.topLevelBindings && this.outerBindings.has(stmt.name));
      if (!stmt.exported) this.trackDeclaration(stmt.name, mangled, 'constant', this.currentLoc);
      this.emit(out, { op: 'STORE', name: mangled });
      return;
    }
    this.compileExpr(stmt.value, out, bindings);
    const st = this.staticType(stmt.value, bindings);
    const mangled = bindings.declare(stmt.name, { kind: 'constant', type: st ?? undefined }, this.currentLoc,
      bindings !== this.topLevelBindings && this.outerBindings.has(stmt.name));
    if (!stmt.exported) this.trackDeclaration(stmt.name, mangled, 'constant', this.currentLoc);
    this.emit(out, { op: 'STORE', name: mangled });
  }

  private compileVarDecl(
    stmt: VarDeclaration,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const extraOuter = bindings !== this.topLevelBindings && this.outerBindings.has(stmt.name);
    if (stmt.precall) {
      const rt = this.compilePrecall(stmt.precall, out, bindings);
      this.compileExpr(stmt.value, out, bindings);
      const mangled = bindings.declare(stmt.name, { kind: 'var', type: rt }, this.currentLoc, extraOuter);
      this.trackDeclaration(stmt.name, mangled, 'var', this.currentLoc);
      this.emit(out, { op: 'STORE_VAR', name: mangled });
      return;
    }
    this.compileExpr(stmt.value, out, bindings);
    const st = this.staticType(stmt.value, bindings);
    const mangled = bindings.declare(stmt.name, { kind: 'var', type: st ?? undefined }, this.currentLoc, extraOuter);
    this.trackDeclaration(stmt.name, mangled, 'var', this.currentLoc);
    this.emit(out, { op: 'STORE_VAR', name: mangled });
  }

  private compileChange(
    stmt: ChangeStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const info = bindings.lookup(stmt.name);
    if (!info) {
      throw new CompileError(
        `Cannot change '${stmt.name}': no such variable declared in this function`,
      this.currentLoc);
    }
    if (info.kind !== 'var') {
      throw new CompileError(
        `Cannot change '${stmt.name}': it is a ${info.kind === 'constant' ? "'constant' binding (immutable)" : info.kind === 'param' ? 'parameter' : 'loop variable'}, not a 'variable'`,
      this.currentLoc);
    }
    if (stmt.precall) {
      const rt = this.compilePrecall(stmt.precall, out, bindings);
      if (info.type) {
        if (!this.canAssignToExpected(info.type, rt, stmt.value)) {
          throw new CompileError(
            `Type mismatch: cannot change '${stmt.name}' from ${typeToString(info.type)} to ${typeToString(rt)}`,
            this.currentLoc,
          );
        }
      }
      if (info.type) this.compileExprWithExpected(stmt.value, info.type, out, bindings);
      else this.compileExpr(stmt.value, out, bindings);
      this.emit(out, { op: 'STORE_VAR', name: info.mangled });
      this.invalidateNarrowing(stmt.name);
      return;
    }
    if (info.type) {
      const rhs = this.staticType(stmt.value, bindings);
      if (!this.canAssignToExpected(info.type, rhs, stmt.value)) {
        throw new CompileError(
          `Type mismatch: cannot change '${stmt.name}' from ${typeToString(info.type)} to ${rhs ? typeToString(rhs) : 'unknown'}`,
        this.currentLoc);
      }
      this.compileExprWithExpected(stmt.value, info.type, out, bindings);
    } else {
      this.compileExpr(stmt.value, out, bindings);
    }
    this.emit(out, { op: 'STORE_VAR', name: info.mangled });
    this.invalidateNarrowing(stmt.name);
  }

  /**
   * Prepares the collection operand of a mutation statement (the TARGET in
   * `append V to TARGET`, `change item N of TARGET to V`, ...).
   *
   * - Bare identifier: resolves the binding (throwing `noBinding(name)` if it
   *   doesn't exist) and honours flow-narrowing of optionals. Nothing is
   *   emitted until `load()` is called.
   * - Any other expression (`item 2 of grid`, `xs of p`, ...): evaluated
   *   exactly once, right now, into a fresh temp; `load()` reloads the temp
   *   and `cleanup()` deletes it. Because collections and mutable structs are
   *   references, mutating the loaded value mutates the original in place.
   *
   * `label` is the quoted source text, for error messages.
   */
  private prepareMutationTarget(
    t: MutationTarget,
    bindings: Scope,
    out: Instruction[],
    noBinding: (label: string) => string,
  ): { type: ChatterType | null; label: string; load: () => void; cleanup: () => void } {
    const label = `'${t.targetText}'`;
    if (t.target.type === 'IdentifierExpression') {
      const name = t.target.name;
      const resolved = this.lookupBindingWithOuter(name, bindings);
      if (!resolved) throw new CompileError(noBinding(label), this.currentLoc);
      const info = resolved.info;
      const narrowedType = this.getNarrowedType(name);
      return {
        type: narrowedType ?? info.type ?? null,
        label,
        load: () => {
          this.emit(out, { op: 'LOAD', name: info.mangled });
          if (narrowedType) this.emit(out, { op: 'UNWRAP_OPTIONAL' });
        },
        cleanup: () => {},
      };
    }
    const type = this.staticType(t.target, bindings);
    const tmp = this.freshName('mut_target');
    this.compileExpr(t.target, out, bindings);
    this.emit(out, { op: 'STORE', name: tmp });
    return {
      type,
      label,
      load: () => { this.emit(out, { op: 'LOAD', name: tmp }); },
      cleanup: () => { this.emit(out, { op: 'DELETE', name: tmp }); },
    };
  }

  private compileChangeItem(
    stmt: ChangeItemStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const tgt = this.prepareMutationTarget(stmt, bindings, out,
      (l) => `Cannot change item of ${l}: no such binding`);
    const type = tgt.type;
    if (type && type.kind === 'uniqueList') {
      throw new CompileError(
        `'change item N of NAME' is not a unique-list operation; unique lists do not support random access (name ${tgt.label})`,
      this.currentLoc);
    }
    if (!type || type.kind !== 'list') {
      if (type) {
        throw new CompileError(
          `Cannot change item of ${tgt.label}: not a list (type ${typeToString(type)})`,
        this.currentLoc);
      }
    } else {
      const rhs = this.staticType(stmt.value, bindings);
      const rc = elementCode(rhs);
      if (rc !== null && !this.canAssignToExpected(type.element, rhs, stmt.value)) {
        throw new CompileError(
          `Type mismatch: cannot assign ${elementHuman(rc)} to list of ${elementHuman(type.element)}`,
        this.currentLoc);
      }
    }
    // Emit: <list>; <index>; <value>; LIST_SET
    // If `end` sentinel appears in the index, stash the list in a tmp first
    // so we can compute length once for the sentinel.
    if (containsEndSentinel(stmt.index)) {
      const listTmp = this.freshName('chgitem_list');
      const lenTmp = this.freshName('chgitem_len');
      tgt.load();
      this.emit(out, { op: 'STORE', name: listTmp });
      this.emit(out, { op: 'LOAD', name: listTmp });
      this.emit(out, { op: 'LENGTH' });
      this.emit(out, { op: 'STORE', name: lenTmp });
      this.emit(out, { op: 'LOAD', name: listTmp });
      this.endLenTmpStack.push(lenTmp);
      try { this.compileExpr(stmt.index, out, bindings); } finally { this.endLenTmpStack.pop(); }
      this.compileElementValue(type, stmt.value, out, bindings);
      this.emit(out, { op: 'LIST_SET' });
      this.emit(out, { op: 'DELETE', name: listTmp });
      this.emit(out, { op: 'DELETE', name: lenTmp });
    } else {
      tgt.load();
      this.compileExpr(stmt.index, out, bindings);
      this.compileElementValue(type, stmt.value, out, bindings);
      this.emit(out, { op: 'LIST_SET' });
    }
    tgt.cleanup();
  }

  private compileChangeField(
    stmt: ChangeFieldStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const tgt = this.prepareMutationTarget(stmt, bindings, out,
      (l) => `Cannot change field of ${l}: no such binding`);
    const targetType = tgt.type;
    let fieldType: ChatterType | null = null;
    if (targetType) {
      if (targetType.kind === 'struct') {
        throw new CompileError(
          `cannot mutate immutable struct ${unmangleTypeName(targetType.mangled)} — use 'with' for copy-on-update`,
          this.currentLoc,
        );
      }
      if (targetType.kind !== 'mutableStruct') {
        throw new CompileError(`Cannot change field of ${tgt.label}: not a mutable struct (type ${typeToString(targetType)})`, this.currentLoc);
      }
      const sinfo = this.structInfoForType(targetType);
      const decl = sinfo?.fields.find(d => d.name === stmt.fieldName);
      if (!decl) {
        throw new CompileError(`struct '${unmangleTypeName(targetType.mangled)}' has no field '${stmt.fieldName}'`, this.currentLoc);
      }
      fieldType = decl.type;
      const vt = this.staticType(stmt.value, bindings);
      if (!this.canAssignToExpected(fieldType, vt, stmt.value)) {
        throw new CompileError(
          `Type mismatch: cannot change field '${stmt.fieldName}' from ${typeToString(fieldType)} to ${vt ? typeToString(vt) : 'unknown'}`,
          this.currentLoc,
        );
      }
    }
    tgt.load();
    if (fieldType) this.compileExprWithExpected(stmt.value, fieldType, out, bindings);
    else this.compileExpr(stmt.value, out, bindings);
    this.emit(out, { op: 'MUTABLE_STRUCT_SET', fieldName: stmt.fieldName });
    tgt.cleanup();
  }

  private compileListMutationTarget(
    t: MutationTarget,
    bindings: Scope,
    out: Instruction[],
    op: string,
  ): { type: ChatterType | null; load: () => void; cleanup: () => void } {
    const tgt = this.prepareMutationTarget(t, bindings, out,
      (l) => `Cannot ${op} to ${l}: no such binding`);
    if (tgt.type && tgt.type.kind === 'uniqueList') {
      throw new CompileError(
        `'${op}' is a list operation; unique lists use 'add' / 'remove EXPR from NAME' instead (name ${tgt.label})`,
      this.currentLoc);
    }
    if (tgt.type && tgt.type.kind !== 'list') {
      throw new CompileError(
        `Cannot ${op} to ${tgt.label}: not a list (type ${typeToString(tgt.type)})`,
      this.currentLoc);
    }
    return tgt;
  }

  private checkElementType(
    listType: ChatterType | null,
    value: Expression,
    bindings: Scope,
    op: string,
  ): void {
    if (listType && listType.kind === 'list') {
      const rhs = this.staticType(value, bindings);
      const rc = elementCode(rhs);
      if (rc !== null && !this.canAssignToExpected(listType.element, rhs, value)) {
        throw new CompileError(
          `Type mismatch: cannot ${op} ${elementHuman(rc)} to list of ${elementHuman(listType.element)}`,
        this.currentLoc);
      }
    }
  }

  /**
   * Compile a value being stored into a list / unique list. When the
   * container's element type is known, compile against it so a bare `T` is
   * auto-wrapped into an `optional T` element slot (and `none` gets its type).
   */
  private compileElementValue(
    containerType: ChatterType | null,
    value: Expression,
    out: Instruction[],
    bindings: Scope,
  ): void {
    if (containerType && (containerType.kind === 'list' || containerType.kind === 'uniqueList')) {
      this.compileExprWithExpected(value, containerType.element, out, bindings);
    } else {
      this.compileExpr(value, out, bindings);
    }
  }

  private compileAppend(
    stmt: AppendStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const lt = this.compileListMutationTarget(stmt, bindings, out, 'append');
    this.checkElementType(lt.type, stmt.value, bindings, 'append');
    lt.load();
    this.compileElementValue(lt.type, stmt.value, out, bindings);
    this.emit(out, { op: 'LIST_APPEND' });
    lt.cleanup();
  }

  private compilePrepend(
    stmt: PrependStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const lt = this.compileListMutationTarget(stmt, bindings, out, 'prepend');
    this.checkElementType(lt.type, stmt.value, bindings, 'prepend');
    lt.load();
    this.compileElementValue(lt.type, stmt.value, out, bindings);
    this.emit(out, { op: 'LIST_PREPEND' });
    lt.cleanup();
  }

  private compileInsert(
    stmt: InsertStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const lt = this.compileListMutationTarget(stmt, bindings, out, 'insert');
    this.checkElementType(lt.type, stmt.value, bindings, 'insert');
    lt.load();
    this.compileExpr(stmt.index, out, bindings);
    this.compileElementValue(lt.type, stmt.value, out, bindings);
    this.emit(out, { op: 'LIST_INSERT' });
    lt.cleanup();
  }

  private compileRemove(
    stmt: RemoveItemStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const lt = this.compileListMutationTarget(stmt, bindings, out, 'remove');
    lt.load();
    this.compileExpr(stmt.index, out, bindings);
    this.emit(out, { op: 'LIST_REMOVE' });
    lt.cleanup();
  }

  private compileRemoveValue(
    stmt: RemoveValueStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const tgt = this.prepareMutationTarget(stmt, bindings, out,
      (l) => `Cannot remove value from ${l}: no such binding`);
    const type = tgt.type;
    if (type) {
      if (type.kind === 'list') {
        throw new CompileError(
          `'remove EXPR from NAME' is not a list operation; use 'remove item N from NAME' (name ${tgt.label})`,
        this.currentLoc);
      }
      if (type.kind === 'dict') {
        const rhs = this.staticType(stmt.value, bindings);
        const rc = elementCode(rhs);
        if (rc !== null && !typesEqual(rc, type.keyType)) {
          throw new CompileError(
            `Type mismatch: dictionary key has type ${elementHuman(type.keyType)}, got ${elementHuman(rc)}`,
          this.currentLoc);
        }
        tgt.load();
        this.compileExpr(stmt.value, out, bindings);
        this.emit(out, { op: 'DICT_REMOVE' });
        tgt.cleanup();
        return;
      }
      if (type.kind !== 'uniqueList') {
        throw new CompileError(
          `Cannot remove value from ${tgt.label}: not a unique list or dictionary (type ${typeToString(type)})`,
        this.currentLoc);
      }
      // Element-type check.
      const rhs = this.staticType(stmt.value, bindings);
      const rc = elementCode(rhs);
      if (rc !== null && !typesEqual(rc, type.element)) {
        throw new CompileError(
          `Type mismatch: cannot remove ${elementHuman(rc)} from unique list of ${elementHuman(type.element)}`,
        this.currentLoc);
      }
    }
    tgt.load();
    this.compileExpr(stmt.value, out, bindings);
    this.emit(out, { op: 'UNIQUE_LIST_REMOVE' });
    tgt.cleanup();
  }

  private compileCompoundAssign(
    stmt: CompoundAssignStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const target = stmt.target;
    if (target.kind !== 'name' && stmt.op === 'add'
        && this.compileAddToCollectionSlot(stmt, target, out, bindings)) {
      return;
    }
    if (target.kind === 'listItem') {
      this.compileCompoundAssignListItem(stmt, target, out, bindings);
      return;
    }
    if (target.kind === 'dictValue') {
      this.compileCompoundAssignDictValue(stmt, target, out, bindings);
      return;
    }
    if (target.kind === 'field') {
      this.compileCompoundAssignField(stmt, target, out, bindings);
      return;
    }
    const name = target.name;
    const resolved = this.lookupBindingWithOuter(name, bindings);
    if (!resolved) {
      throw new CompileError(
        `Cannot ${stmt.op} '${name}': no such variable declared in this function`,
      this.currentLoc);
    }
    const info = resolved.info;
    // `add EXPR to NAME` is overloaded: for unique-list bindings, route to UNIQUE_LIST_ADD.
    // De underlying unique list is mutable through aliases, so dis works on any binding
    // (including module top-level).
    if (stmt.op === 'add' && info.type && info.type.kind === 'uniqueList') {
      const rhs = this.staticType(stmt.value, bindings);
      const rc = elementCode(rhs);
      if (rc !== null && !this.canAssignToExpected(info.type.element, rhs, stmt.value)) {
        throw new CompileError(
          `Type mismatch: cannot add ${elementHuman(rc)} to unique list of ${elementHuman(info.type.element)}`,
        this.currentLoc);
      }
      this.emit(out, { op: 'LOAD', name: info.mangled });
      this.compileElementValue(info.type, stmt.value, out, bindings);
      this.emit(out, { op: 'UNIQUE_LIST_ADD' });
      return;
    }
    // `add EXPR to NAME` on a list → helpful error pointing at append/prepend/insert at.
    if (stmt.op === 'add' && info.type && info.type.kind === 'list') {
      throw new CompileError(
        `'add' cannot insert into a list (use 'append', 'prepend', or 'insert at' for '${name}')`,
      this.currentLoc);
    }
    // Bare-NAME arithmetic sugar on a number variable is restricted to de
    // current function body's scope chain (parallel to `change NAME to V`).
    if (resolved.fromOuter) {
      throw new CompileError(
        `Cannot ${stmt.op} '${name}': arithmetic sugar can only target variables declared in this function (use 'change item N of L' or 'change value of K in D' to mutate module-top-level collections)`,
      this.currentLoc);
    }
    if (info.kind !== 'var') {
      throw new CompileError(
        `Cannot ${stmt.op} '${name}': it is a ${info.kind === 'constant' ? "'constant' binding (immutable)" : info.kind === 'param' ? 'parameter' : 'loop variable'}, not a 'variable'`,
      this.currentLoc);
    }
    if (info.type !== undefined && !(info.type.kind === 'scalar' && info.type.name === 'number')) {
      throw new CompileError(
        `Cannot ${stmt.op} '${name}': its type is ${typeToString(info.type)}, not number`,
      this.currentLoc);
    }
    // Emit: LOAD name; <value>; OP; STORE_VAR name
    this.emit(out, { op: 'LOAD', name: info.mangled });
    this.compileExpr(stmt.value, out, bindings);
    this.emitArithOp(stmt.op, out);
    this.emit(out, { op: 'STORE_VAR', name: info.mangled });
  }

  /**
   * `add EXPR to SLOT`, where SLOT is `item N of L`, `value of K in D`, or
   * `FIELD of S`, is overloaded on the slot's type: arithmetic for a number,
   * unique-list insert for a unique list. Returns true if it compiled a
   * unique-list insert (or threw); false means "fall through to arithmetic".
   * When the slot's type can't be determined at compile time the statement is
   * ambiguous, so it's a compile error.
   */
  private compileAddToCollectionSlot(
    stmt: CompoundAssignStatement,
    target: Exclude<CompoundAssignStatement['target'], { kind: 'name' }>,
    out: Instruction[],
    bindings: Scope,
  ): boolean {
    let containerType: ChatterType | null;
    if (target.target.type === 'IdentifierExpression') {
      const resolved = this.lookupBindingWithOuter(target.target.name, bindings);
      if (!resolved) return false; // let the specific path report "no such binding"
      containerType = this.getNarrowedType(target.target.name) ?? resolved.info.type ?? null;
    } else {
      containerType = this.staticType(target.target, bindings);
    }
    let slotType: ChatterType | null = null;
    let slotExpr: Expression;
    if (target.kind === 'listItem') {
      if (containerType && containerType.kind !== 'list') return false;
      if (containerType) slotType = containerType.element;
      slotExpr = { type: 'ItemAccessExpression', index: target.index, target: target.target } as Expression;
    } else if (target.kind === 'dictValue') {
      if (containerType && containerType.kind !== 'dict') return false;
      if (containerType) slotType = containerType.valueType;
      slotExpr = { type: 'DictGetExpression', key: target.key, dict: target.target } as Expression;
    } else {
      if (containerType && containerType.kind !== 'struct' && containerType.kind !== 'mutableStruct') return false;
      if (containerType) {
        const decl = this.structInfoForType(containerType)?.fields.find(d => d.name === target.fieldName);
        if (!decl) return false;
        slotType = decl.type;
      }
      slotExpr = { type: 'FieldAccessExpression', fieldName: target.fieldName, target: target.target } as Expression;
    }
    if (!slotType) {
      throw new CompileError(
        `cannot tell whether 'add' is arithmetic or a unique-list insert: the type of '${target.targetText}' is not known at compile time`,
        this.currentLoc,
      );
    }
    if (slotType.kind === 'list') {
      throw new CompileError(
        `'add' cannot insert into a list (use 'append', 'prepend', or 'insert at')`,
        this.currentLoc,
      );
    }
    if (slotType.kind !== 'uniqueList') return false;
    const rhsType = this.staticType(stmt.value, bindings);
    const rc = elementCode(rhsType);
    if (rc !== null && !this.canAssignToExpected(slotType.element, rhsType, stmt.value)) {
      throw new CompileError(
        `Type mismatch: cannot add ${elementHuman(rc)} to unique list of ${elementHuman(slotType.element)}`,
        this.currentLoc,
      );
    }
    this.compileExpr(slotExpr, out, bindings);
    this.compileElementValue(slotType, stmt.value, out, bindings);
    this.emit(out, { op: 'UNIQUE_LIST_ADD' });
    return true;
  }

  private emitArithOp(op: 'add' | 'subtract' | 'multiply' | 'divide', out: Instruction[]): void {
    switch (op) {
      case 'add':      this.emit(out, { op: 'ADD' }); break;
      case 'subtract': this.emit(out, { op: 'SUB' }); break;
      case 'multiply': this.emit(out, { op: 'MUL' }); break;
      case 'divide':   this.emit(out, { op: 'DIV' }); break;
    }
  }

  private compileCompoundAssignListItem(
    stmt: CompoundAssignStatement,
    target: Extract<CompoundAssignStatement['target'], { kind: 'listItem' }>,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const tgt = this.prepareMutationTarget(target, bindings, out,
      (l) => `Cannot ${stmt.op} item of ${l}: no such binding`);
    const type = tgt.type;
    if (type && type.kind === 'uniqueList') {
      throw new CompileError(
        `'${stmt.op} ... item N of NAME' is not a unique-list operation; unique lists do not support random access (name ${tgt.label})`,
      this.currentLoc);
    }
    if (type && type.kind !== 'list') {
      throw new CompileError(
        `Cannot ${stmt.op} item of ${tgt.label}: not a list (type ${typeToString(type)})`,
      this.currentLoc);
    }
    if (type && type.kind === 'list' && !(type.element.kind === 'scalar' && type.element.name === 'number')) {
      throw new CompileError(
        `Cannot ${stmt.op} item of ${tgt.label}: its element type is ${elementHuman(type.element)}, not number`,
      this.currentLoc);
    }
    const listTmp = this.freshName('cassign_list');
    const idxTmp = this.freshName('cassign_idx');
    // Stash list and index once so the read and write see identical values.
    tgt.load();
    this.emit(out, { op: 'STORE', name: listTmp });
    tgt.cleanup();
    if (containsEndSentinel(target.index)) {
      const lenTmp = this.freshName('cassign_len');
      this.emit(out, { op: 'LOAD', name: listTmp });
      this.emit(out, { op: 'LENGTH' });
      this.emit(out, { op: 'STORE', name: lenTmp });
      this.endLenTmpStack.push(lenTmp);
      try { this.compileExpr(target.index, out, bindings); } finally { this.endLenTmpStack.pop(); }
      this.emit(out, { op: 'STORE', name: idxTmp });
      this.emit(out, { op: 'DELETE', name: lenTmp });
    } else {
      this.compileExpr(target.index, out, bindings);
      this.emit(out, { op: 'STORE', name: idxTmp });
    }
    // Build LIST_SET stack: list, index, newValue
    this.emit(out, { op: 'LOAD', name: listTmp });
    this.emit(out, { op: 'LOAD', name: idxTmp });
    // newValue = oldValue OP rhs
    this.emit(out, { op: 'LOAD', name: listTmp });
    this.emit(out, { op: 'LOAD', name: idxTmp });
    this.emit(out, { op: 'LIST_GET' });
    this.compileExpr(stmt.value, out, bindings);
    this.emitArithOp(stmt.op, out);
    this.emit(out, { op: 'LIST_SET' });
    this.emit(out, { op: 'DELETE', name: listTmp });
    this.emit(out, { op: 'DELETE', name: idxTmp });
  }

  private compileCompoundAssignDictValue(
    stmt: CompoundAssignStatement,
    target: Extract<CompoundAssignStatement['target'], { kind: 'dictValue' }>,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const tgt = this.prepareMutationTarget(target, bindings, out,
      (l) => `Cannot ${stmt.op} value in ${l}: no such binding`);
    const type = tgt.type;
    if (type) {
      if (type.kind !== 'dict') {
        throw new CompileError(
          `Cannot ${stmt.op} value in ${tgt.label}: not a dictionary (type ${typeToString(type)})`,
        this.currentLoc);
      }
      if (!(type.valueType.kind === 'scalar' && type.valueType.name === 'number')) {
        throw new CompileError(
          `Cannot ${stmt.op} value in ${tgt.label}: its value type is ${elementHuman(type.valueType)}, not number`,
        this.currentLoc);
      }
      const kt = this.staticType(target.key, bindings);
      const kc = elementCode(kt);
      if (kc !== null && !typesEqual(kc, type.keyType)) {
        throw new CompileError(
          `Type mismatch: dictionary key has type ${elementHuman(type.keyType)}, got ${elementHuman(kc)}`,
        this.currentLoc);
      }
    }
    const dictTmp = this.freshName('cassign_dict');
    const keyTmp = this.freshName('cassign_key');
    tgt.load();
    this.emit(out, { op: 'STORE', name: dictTmp });
    tgt.cleanup();
    this.compileExpr(target.key, out, bindings);
    this.emit(out, { op: 'STORE', name: keyTmp });
    // Build DICT_SET stack: dict, key, newValue
    this.emit(out, { op: 'LOAD', name: dictTmp });
    this.emit(out, { op: 'LOAD', name: keyTmp });
    // newValue = oldValue OP rhs
    this.emit(out, { op: 'LOAD', name: dictTmp });
    this.emit(out, { op: 'LOAD', name: keyTmp });
    this.emit(out, { op: 'DICT_GET' });
    this.compileExpr(stmt.value, out, bindings);
    this.emitArithOp(stmt.op, out);
    this.emit(out, { op: 'DICT_SET' });
    this.emit(out, { op: 'DELETE', name: dictTmp });
    this.emit(out, { op: 'DELETE', name: keyTmp });
  }

  private compileCompoundAssignField(
    stmt: CompoundAssignStatement,
    target: Extract<CompoundAssignStatement['target'], { kind: 'field' }>,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const tgt = this.prepareMutationTarget(target, bindings, out,
      (l) => `Cannot ${stmt.op} field of ${l}: no such binding`);
    const targetType = tgt.type;
    if (targetType) {
      if (targetType.kind === 'struct') {
        throw new CompileError(
          `cannot mutate immutable struct ${unmangleTypeName(targetType.mangled)} — use 'with' for copy-on-update`,
          this.currentLoc,
        );
      }
      if (targetType.kind !== 'mutableStruct') {
        throw new CompileError(`Cannot ${stmt.op} field of ${tgt.label}: not a mutable struct (type ${typeToString(targetType)})`, this.currentLoc);
      }
      const sinfo = this.structInfoForType(targetType);
      const decl = sinfo?.fields.find(d => d.name === target.fieldName);
      if (!decl) {
        throw new CompileError(`struct '${unmangleTypeName(targetType.mangled)}' has no field '${target.fieldName}'`, this.currentLoc);
      }
      if (!(decl.type.kind === 'scalar' && decl.type.name === 'number')) {
        throw new CompileError(`Cannot ${stmt.op} field '${target.fieldName}' of ${tgt.label}: its type is ${typeToString(decl.type)}, not number`, this.currentLoc);
      }
    }
    const targetTmp = this.freshName('cassign_struct');
    tgt.load();
    this.emit(out, { op: 'STORE', name: targetTmp });
    tgt.cleanup();
    this.emit(out, { op: 'LOAD', name: targetTmp });
    this.emit(out, { op: 'LOAD', name: targetTmp });
    this.emit(out, { op: 'MUTABLE_STRUCT_GET', fieldName: target.fieldName });
    this.compileExpr(stmt.value, out, bindings);
    this.emitArithOp(stmt.op, out);
    this.emit(out, { op: 'MUTABLE_STRUCT_SET', fieldName: target.fieldName });
    this.emit(out, { op: 'DELETE', name: targetTmp });
  }

  private compileFuncDecl(stmt: FunctionDeclaration): void {
    if (stmt.typeVars && stmt.typeVars.length > 0) return;
    const params = stmt.params.map(p => p.name);

    // Params may not shadow outer-scope bindings
    for (const param of params) {
      if (this.outerBindings.has(param)) {
        throw new CompileError(
          `Parameter '${param}' in function '${stmt.name}' shadows outer binding`,
        this.currentLoc);
      }
    }

    // Typed functions: every execution path must end with an explicit `return EXPR`.
    if (stmt.returnType !== null) {
      if (!blockTerminates(stmt.body)) {
        throw new CompileError(
          `missing return in typed function '${stmt.name}'; every path must return a ${typeToString(this.fromAnnotation(stmt.returnType))}`,
        this.currentLoc);
      }
    }

    const instructions: Instruction[] = [];
    const mangledName = this.functionMangled.get(stmt.name) ?? stmt.name;
    const funcDef: FunctionDef = { name: mangledName, params, instructions };
    this.functions.set(mangledName, funcDef);

    const funcBindings: Scope = new Scope(null, null);
    // Set up per-function tracking
    const prevFuncDeclared = this.currentFuncDeclared;
    const prevFuncUsed = this.currentFuncUsed;
    this.currentFuncDeclared = new Map();
    this.currentFuncUsed = new Set();

    for (const p of stmt.params) {
      const paramMangled = funcBindings.declare(p.name, {
        kind: 'param',
        type: this.fromAnnotation(p.paramType),
      }, this.currentLoc);
      this.trackDeclaration(p.name, paramMangled, 'param', locOf(stmt as any));
    }
    const prevReturnType = this.currentFuncReturnType;
    const prevFuncName = this.currentFuncName;
    const prevItType = this.currentItType;
    const prevNarrowingStack = this.narrowingStack;
    this.currentFuncReturnType = stmt.returnType === null ? null : this.fromAnnotation(stmt.returnType);
    this.currentFuncName = stmt.name;
    this.currentItType = null;  // `it` is per-frame; unknown at function entry
    // Each function body starts with no narrowings: facts proven in another
    // function (or at module top level) say nothing about this frame's values.
    this.narrowingStack = [new Map()];
    try {
      for (const bodyStmt of stmt.body) {
        this.compileStatement(bodyStmt, instructions, funcBindings);
      }
    } finally {
      this.currentFuncReturnType = prevReturnType;
      this.currentFuncName = prevFuncName;
      this.currentItType = prevItType;
      this.narrowingStack = prevNarrowingStack;
    }
    if (stmt.returnType === null) {
      // Void: implicit `return 0` so the call site has a value to DROP.
      this.emit(instructions, { op: 'PUSH_INT', value: 0 });
      this.emit(instructions, { op: 'RETURN' });
    }
    // Generate unused-binding warnings for this function
    for (const [mangled, info] of this.currentFuncDeclared) {
      if (!this.currentFuncUsed.has(mangled)) {
        const kindLabel = info.kind === 'param' ? 'parameter'
                        : info.kind === 'loop'  ? 'loop variable'
                        : info.kind === 'var'   ? 'variable'
                        : info.kind;
        this.warnings.push(new CompileWarning(`unused ${kindLabel} '${info.name}'`, info.loc));
      }
    }
    // Merge used names into module-level set
    for (const n of this.currentFuncUsed) this.moduleUsedNames.add(n);
    this.currentFuncDeclared = prevFuncDeclared;
    this.currentFuncUsed = prevFuncUsed;

    // Snapshot every name minted inside this function (params + block-scope
    // locals + compiler temps). The post-processor uses this to avoid
    // rewriting local references when a local shares a name with a top-level
    // binding.
    this.functionLocals.set(mangledName, new Set(funcBindings.allMangledInFunction));
  }

  private validateGenericFunction(decl: FunctionDeclaration): void {
    const typeVars = decl.typeVars ?? [];
    if (typeVars.length === 0) return;

    const prevTypeVarSet = this.currentTypeVarSet;
    const prevTypeVarBindings = this.currentTypeVarBindings;
    const prevIsInsideGenericBody = this.isInsideGenericBody;
    const prevGenericBaseName = this.currentGenericBaseName;
    const prevInGenericValidation = this.inGenericValidation;
    const prevReturnType = this.currentFuncReturnType;
    const prevFuncName = this.currentFuncName;
    const prevItType = this.currentItType;
    const prevNarrowingStack = this.narrowingStack;

    this.currentTypeVarSet = new Set(typeVars);
    this.currentTypeVarBindings = new Map();
    this.isInsideGenericBody = true;
    this.currentGenericBaseName = decl.name;
    this.inGenericValidation = true;

    const dummyOut: Instruction[] = [];
    const funcBindings: Scope = new Scope(null, null);
    const declLoc = locOf(decl as Located);
    this.locStack.push(declLoc ?? this.currentLoc);
    try {
      for (const p of decl.params) {
        if (this.outerBindings.has(p.name)) {
          throw new CompileError(
            `Parameter '${p.name}' in function '${decl.name}' shadows outer binding`,
            declLoc,
          );
        }
      }
      for (const p of decl.params) {
        funcBindings.declare(p.name, {
          kind: 'param',
          type: this.fromAnnotation(p.paramType, declLoc),
        }, declLoc);
      }
      const rt = decl.returnType ? this.fromAnnotation(decl.returnType, declLoc) : null;
      if (rt !== null && !blockTerminates(decl.body)) {
        throw new CompileError(
          `missing return in typed function '${decl.name}'; every path must return a ${typeToString(rt)}`,
          declLoc,
        );
      }
      this.currentFuncReturnType = rt;
      this.currentFuncName = decl.name;
      this.currentItType = null;
      this.narrowingStack = [new Map()];  // fresh frame: no narrowings carry in
      for (const bodyStmt of decl.body) {
        this.compileStatement(bodyStmt, dummyOut, funcBindings);
      }
    } finally {
      this.narrowingStack = prevNarrowingStack;
      this.locStack.pop();
      this.currentTypeVarSet = prevTypeVarSet;
      this.currentTypeVarBindings = prevTypeVarBindings;
      this.isInsideGenericBody = prevIsInsideGenericBody;
      this.currentGenericBaseName = prevGenericBaseName;
      this.inGenericValidation = prevInGenericValidation;
      this.currentFuncReturnType = prevReturnType;
      this.currentFuncName = prevFuncName;
      this.currentItType = prevItType;
    }
  }

  private withGenericTypeVars<T>(genInfo: GenericFunctionInfo, concreteBindings: Map<string, ChatterType> | null, fn: () => T): T {
    const prevTypeVarSet = this.currentTypeVarSet;
    const prevTypeVarBindings = this.currentTypeVarBindings;
    this.currentTypeVarSet = new Set(genInfo.typeVars);
    this.currentTypeVarBindings = concreteBindings ?? new Map();
    try {
      return fn();
    } finally {
      this.currentTypeVarSet = prevTypeVarSet;
      this.currentTypeVarBindings = prevTypeVarBindings;
    }
  }

  private annotatedGenericParamType(genInfo: GenericFunctionInfo, param: FunctionParam): ChatterType {
    return this.withGenericTypeVars(genInfo, null, () => this.fromAnnotation(param.paramType, this.currentLoc));
  }

  private buildGenericBoundArgs(call: CallStatement, genInfo: GenericFunctionInfo): Expression[] {
    const sig = genInfo.params;
    const bound: Array<Expression | undefined> = new Array(sig.length).fill(undefined);
    let positionalUsed = false;
    for (const arg of call.args) {
      if (arg.name === null) {
        if (positionalUsed) {
          throw new CompileError(`Multiple positional arguments in call to '${call.name}'`, this.currentLoc);
        }
        if (sig.length === 0) {
          throw new CompileError(`Function '${call.name}' takes no arguments`, this.currentLoc);
        }
        bound[0] = arg.value;
        positionalUsed = true;
      } else {
        let idx = -1;
        for (let i = 0; i < sig.length; i++) {
          if (bound[i] === undefined && sig[i].label === arg.name) { idx = i; break; }
        }
        if (idx === -1) {
          const anyMatch = sig.some(p => p.label === arg.name);
          if (anyMatch) {
            throw new CompileError(`Too many arguments with label '${arg.name}' in call to '${call.name}'`, this.currentLoc);
          }
          throw new CompileError(`Unknown argument label '${arg.name}' in call to '${call.name}'`, this.currentLoc);
        }
        bound[idx] = arg.value;
      }
    }
    for (let i = 0; i < sig.length; i++) {
      if (bound[i] === undefined) {
        throw new CompileError(`Missing argument for parameter '${sig[i].name}' in call to '${call.name}'`, this.currentLoc);
      }
    }
    return bound as Expression[];
  }

  private bindGenericTypeVarsForCall(
    call: CallStatement,
    genInfo: GenericFunctionInfo,
    boundArgs: Expression[],
    bindings: Scope,
    allowTypeVarArgs: boolean,
  ): Map<string, ChatterType> {
    const typeBindings = new Map<string, ChatterType>();
    const tvBoundBy = new Map<string, string>();

    const bind = (annotated: ChatterType, concrete: ChatterType, paramName: string): void => {
      if (annotated.kind === 'typeVar') {
        const existing = typeBindings.get(annotated.name);
        if (existing !== undefined) {
          if (!typesEqual(existing, concrete)) {
            throw new CompileError(
              `cannot resolve type variable '${annotated.name}' in call to '${call.name}': bound to ${typeToString(existing)} by arg '${tvBoundBy.get(annotated.name) ?? '?'}', but ${typeToString(concrete)} by arg '${paramName}'`,
              this.currentLoc,
            );
          }
        } else {
          typeBindings.set(annotated.name, concrete);
          tvBoundBy.set(annotated.name, paramName);
        }
        return;
      }
      if (annotated.kind === 'optional' && concrete.kind !== 'optional') {
        bind(annotated.element, concrete, paramName);
        return;
      }
      if (annotated.kind !== concrete.kind) {
        throw new CompileError(
          `Type mismatch in call to '${call.name}' arg '${paramName}': expected ${typeToString(annotated)}, got ${typeToString(concrete)}`,
          this.currentLoc,
        );
      }
      switch (annotated.kind) {
        case 'scalar':
          if (concrete.kind !== 'scalar' || annotated.name !== concrete.name) {
            throw new CompileError(`Type mismatch in call to '${call.name}' arg '${paramName}': expected ${typeToString(annotated)}, got ${typeToString(concrete)}`, this.currentLoc);
          }
          return;
        case 'struct':
        case 'mutableStruct':
          if (concrete.kind !== annotated.kind) {
            throw new CompileError(`Type mismatch in call to '${call.name}' arg '${paramName}': expected ${typeToString(annotated)}, got ${typeToString(concrete)}`, this.currentLoc);
          }
          if (annotated.genericBase && concrete.genericBase && annotated.genericBase === concrete.genericBase && annotated.typeArgs && concrete.typeArgs && annotated.typeArgs.length === concrete.typeArgs.length) {
            for (let i = 0; i < annotated.typeArgs.length; i++) {
              bind(annotated.typeArgs[i], concrete.typeArgs[i], paramName);
            }
            return;
          }
          if (annotated.mangled !== concrete.mangled) {
            throw new CompileError(`Type mismatch in call to '${call.name}' arg '${paramName}': expected ${typeToString(annotated)}, got ${typeToString(concrete)}`, this.currentLoc);
          }
          return;
        case 'list': bind(annotated.element, (concrete as Extract<ChatterType, { kind: 'list' }>).element, paramName); return;
        case 'uniqueList': bind(annotated.element, (concrete as Extract<ChatterType, { kind: 'uniqueList' }>).element, paramName); return;
        case 'dict': {
          const c = concrete as Extract<ChatterType, { kind: 'dict' }>;
          bind(annotated.keyType, c.keyType, paramName);
          bind(annotated.valueType, c.valueType, paramName);
          return;
        }
        case 'optional': bind(annotated.element, (concrete as Extract<ChatterType, { kind: 'optional' }>).element, paramName); return;
      }
    };

    for (let i = 0; i < genInfo.params.length; i++) {
      const argType = this.staticType(boundArgs[i], bindings);
      if (argType === null) {
        throw new CompileError(
          `cannot call generic function '${call.name}' with arg of unknown type; consider using a typed function call or annotating the source list`,
          this.currentLoc,
        );
      }
      if (argType.kind === 'typeVar' && !allowTypeVarArgs) {
        throw new CompileError(
          `cannot call generic function '${call.name}' with arg of unknown type; consider using a typed function call or annotating the source list`,
          this.currentLoc,
        );
      }
      bind(this.annotatedGenericParamType(genInfo, genInfo.params[i]), argType, genInfo.params[i].name);
    }

    for (const tv of genInfo.typeVars) {
      if (!typeBindings.has(tv)) {
        throw new CompileError(`cannot resolve type variable '${tv}' in call to '${call.name}': no argument provides this type`, this.currentLoc);
      }
    }
    return typeBindings;
  }

  private monomorphize(
    genInfo: GenericFunctionInfo,
    typeBindings: Map<string, ChatterType>,
    loc: SourceLocation | undefined,
  ): string {
    const instanceName = `${genInfo.mangled}$${genInfo.typeVars.map(tv => typeCode(typeBindings.get(tv)!)).join('|')}`;
    if (this.monomorphizedCache.has(instanceName)) return instanceName;

    this.monomorphizedCache.add(instanceName);
    const instructions: Instruction[] = [];
    const params = genInfo.params.map(p => p.name);
    const funcDef: FunctionDef = { name: instanceName, params, instructions };
    this.functions.set(instanceName, funcDef);

    const prevTypeVarSet = this.currentTypeVarSet;
    const prevTypeVarBindings = this.currentTypeVarBindings;
    const prevIsInsideGenericBody = this.isInsideGenericBody;
    const prevGenericBaseName = this.currentGenericBaseName;
    const prevInGenericValidation = this.inGenericValidation;
    const prevReturnType = this.currentFuncReturnType;
    const prevFuncName = this.currentFuncName;
    const prevItType = this.currentItType;
    const prevNarrowingStack = this.narrowingStack;

    this.currentTypeVarSet = new Set(genInfo.typeVars);
    this.currentTypeVarBindings = typeBindings;
    this.isInsideGenericBody = true;
    this.currentGenericBaseName = genInfo.localName;
    this.inGenericValidation = false;

    const funcBindings: Scope = new Scope(null, null);
    this.locStack.push(loc ?? this.currentLoc);
    try {
      for (const p of genInfo.params) {
        funcBindings.declare(p.name, {
          kind: 'param',
          type: this.fromAnnotation(p.paramType, loc),
        }, loc);
      }
      const concreteReturnType = genInfo.returnType ? this.fromAnnotation(genInfo.returnType, loc) : null;
      this.currentFuncReturnType = concreteReturnType;
      this.currentFuncName = genInfo.localName;
      this.currentItType = null;
      // Instantiation happens mid-way through compiling a call site; the
      // caller's narrowings must not leak into the generic body.
      this.narrowingStack = [new Map()];
      for (const bodyStmt of genInfo.body) {
        this.compileStatement(bodyStmt, instructions, funcBindings);
      }
      if (concreteReturnType === null) {
        this.emit(instructions, { op: 'PUSH_INT', value: 0 });
        this.emit(instructions, { op: 'RETURN' });
      }
    } finally {
      this.locStack.pop();
      this.currentTypeVarSet = prevTypeVarSet;
      this.currentTypeVarBindings = prevTypeVarBindings;
      this.isInsideGenericBody = prevIsInsideGenericBody;
      this.currentGenericBaseName = prevGenericBaseName;
      this.inGenericValidation = prevInGenericValidation;
      this.currentFuncReturnType = prevReturnType;
      this.currentFuncName = prevFuncName;
      this.currentItType = prevItType;
      this.narrowingStack = prevNarrowingStack;
    }

    this.functionLocals.set(instanceName, new Set(funcBindings.allMangledInFunction));
    return instanceName;
  }

  private compileGenericCallStmt(
    stmt: CallStatement,
    genInfo: GenericFunctionInfo,
    out: Instruction[],
    bindings: Scope,
  ): ChatterType | null {
    if (this.isInsideGenericBody && stmt.name !== this.currentGenericBaseName) {
      throw new CompileError(
        `'${stmt.name}' is a generic function; calling it from inside a generic function is not supported in v1`,
        this.currentLoc,
      );
    }

    const boundArgs = this.buildGenericBoundArgs(stmt, genInfo);
    if (this.inGenericValidation && stmt.name === this.currentGenericBaseName) {
      for (const argExpr of boundArgs) this.compileExpr(argExpr, out, bindings);
      this.emit(out, { op: 'CALL', name: '__generic_validation_self_call__', argCount: genInfo.params.length });
      return genInfo.returnType ? this.fromAnnotation(genInfo.returnType, this.currentLoc) : null;
    }

    const typeBindings = this.bindGenericTypeVarsForCall(stmt, genInfo, boundArgs, bindings, false);
    const instanceName = this.monomorphize(genInfo, typeBindings, this.currentLoc);

    const concreteParamTypes = genInfo.params.map(p => this.withGenericTypeVars(genInfo, typeBindings, () => this.fromAnnotation(p.paramType, this.currentLoc)));
    for (let i = 0; i < boundArgs.length; i++) this.compileExprWithExpected(boundArgs[i], concreteParamTypes[i], out, bindings);
    this.emit(out, { op: 'CALL', name: instanceName, argCount: genInfo.params.length });
    this.calledFunctions.add(stmt.name);

    if (!genInfo.returnType) return null;
    return this.withGenericTypeVars(genInfo, typeBindings, () => this.fromAnnotation(genInfo.returnType!, this.currentLoc));
  }

  private staticTypeForGenericCall(call: CallStatement, genInfo: GenericFunctionInfo, bindings: Scope): ChatterType | null {
    if (!genInfo.returnType) return null;
    try {
      const boundArgs = this.buildGenericBoundArgs(call, genInfo);
      const typeBindings = this.bindGenericTypeVarsForCall(call, genInfo, boundArgs, bindings, this.inGenericValidation);
      return substituteTypeVars(this.withGenericTypeVars(genInfo, null, () => this.fromAnnotation(genInfo.returnType!, this.currentLoc)), typeBindings);
    } catch {
      return null;
    }
  }

  private compileCallStmt(
    stmt: CallStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const sig = this.functionSignatures.get(stmt.name);

    if (sig !== undefined) {
      const bound: Array<Expression | undefined> = new Array(sig.length).fill(undefined);
      let positionalUsed = false;

      for (const arg of stmt.args) {
        if (arg.name === null) {
          if (positionalUsed) {
            throw new CompileError(
              `Multiple positional arguments in call to '${stmt.name}'`,
            this.currentLoc);
          }
          if (sig.length === 0) {
            throw new CompileError(
              `Function '${stmt.name}' takes no arguments`,
            this.currentLoc);
          }
          bound[0] = arg.value;
          positionalUsed = true;
        } else {
          let idx = -1;
          for (let i = 0; i < sig.length; i++) {
            if (bound[i] === undefined && sig[i].label === arg.name) {
              idx = i;
              break;
            }
          }
          if (idx === -1) {
            const anyMatch = sig.some(p => p.label === arg.name);
            if (anyMatch) {
              throw new CompileError(
                `Too many arguments with label '${arg.name}' in call to '${stmt.name}'`,
              this.currentLoc);
            }
            throw new CompileError(
              `Unknown argument label '${arg.name}' in call to '${stmt.name}'`,
            this.currentLoc);
          }
          bound[idx] = arg.value;
        }
      }

      for (let i = 0; i < sig.length; i++) {
        if (bound[i] === undefined) {
          throw new CompileError(
            `Missing argument for parameter '${sig[i].name}' in call to '${stmt.name}'`,
          this.currentLoc);
        }
        const argExpr = bound[i]!;
        // Static type check for arguments.
        const paramType = sig[i].type;
        const argType = this.staticType(argExpr, bindings);
        if (!this.canAssignToExpected(paramType, argType, argExpr)) {
          throw new CompileError(
            `Type mismatch in call to '${stmt.name}' arg '${sig[i].name}': expected ${typeToString(paramType)}, got ${argType ? typeToString(argType) : 'unknown'}`,
          this.currentLoc);
        }
        this.compileExprWithExpected(argExpr, paramType, out, bindings);
      }

      this.emit(out, { op: 'CALL', name: stmt.name, argCount: sig.length });
    } else {
      // Every callable name (local function, import, generic) is known at
      // compile time, so an unknown name is a compile error rather than a
      // runtime failure when the call is first reached.
      // `exit` / `next` / `read` / `type` are contextual words: when the
      // keyword shape doesn't match they parse as calls. Point at the
      // intended construct rather than only reporting an unknown function.
      const hints: Record<string, string> = {
        exit: ` — did you mean 'exit repeat'? (expected 'repeat' after 'exit')`,
        next: ` — did you mean 'next repeat'? (expected 'repeat' after 'next')`,
        read: ` — did you mean 'read file PATH'?`,
      };
      const hint = Object.prototype.hasOwnProperty.call(hints, stmt.name) ? hints[stmt.name] : '';
      throw new CompileError(
        `Undefined function: '${stmt.name}' (is it missing from a 'use ... from' import?)${hint}`,
        this.currentLoc,
      );
    }
    this.calledFunctions.add(stmt.name);
  }

  private compileIf(
    stmt: IfStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const exitJumps: number[] = [];

    const itTypeBefore = this.currentItType;
    const branchEndItTypes: (ChatterType | null)[] = [];
    const fallthroughNarrowings = new Map<string, ChatterType>();
    // Narrowings in force at the end of every arm that can fall out of the
    // `if` (i.e. does not end in return/fail/etc). Code after the `if` may
    // only assume what holds on *all* paths that reach it.
    const exitNarrowings: Map<string, ChatterType>[] = [];

    for (const branch of stmt.branches) {
      const ct = this.staticType(branch.condition, bindings);
      if (ct && !(ct.kind === 'scalar' && ct.name === 'boolean')) {
        throw new CompileError(
          `Type mismatch: 'if' condition must be a boolean, got ${typeToString(ct)}`,
        this.currentLoc);
      }
      const detected = this.detectOptionalNoneCheck(branch.condition, bindings);
      this.compileExpr(branch.condition, out, bindings);
      const jifIdx = out.length;
      this.emit(out, { op: 'JUMP_IF_FALSE', target: -1 });

      this.currentItType = itTypeBefore;
      const branchNarrowings = new Map(fallthroughNarrowings);
      // For `x is not none` (alone or anywhere in an `and` chain), narrow x in the if-body
      for (const [n, t] of this.narrowingsWhenTrue(branch.condition, bindings)) branchNarrowings.set(n, t);
      // For `x is none`, narrow x in the else/fallthrough (inverse logic)
      // But if the body terminates, this narrowing applies to what comes after the if
      this.pushNarrowingScope(branchNarrowings);
      try {
        const branchScope = new Scope(bindings);
        for (const s of branch.body) {
        this.compileStatement(s, out, branchScope);
        }
        branchEndItTypes.push(this.currentItType);
        if (!blockLeavesFlow(branch.body)) exitNarrowings.push(new Map(this.currentNarrowings()));
      } finally {
        this.popNarrowingScope();
      }

      const exitIdx = out.length;
      this.emit(out, { op: 'JUMP', target: -1 });
      exitJumps.push(exitIdx);

      (out[jifIdx] as { op: 'JUMP_IF_FALSE'; target: number }).target = out.length;
      // For `x is none` with terminating body OR any `x is none` (for else), narrow x in fallthrough
      if (detected && detected.isNoneCheck) {
        fallthroughNarrowings.set(detected.name, detected.innerType);
      }
    }

    if (stmt.elseBody) {
      this.currentItType = itTypeBefore;
      // The else block sees the inverse narrowing: if condition was `x is none`, else sees x narrowed
      this.pushNarrowingScope(fallthroughNarrowings);
      try {
        const elseScope = new Scope(bindings);
        for (const s of stmt.elseBody) {
        this.compileStatement(s, out, elseScope);
        }
        branchEndItTypes.push(this.currentItType);
        if (!blockLeavesFlow(stmt.elseBody)) exitNarrowings.push(new Map(this.currentNarrowings()));
      } finally {
        this.popNarrowingScope();
      }
    } else {
      // No else: fall-through carries the pre-statement `it` type, and the
      // "no condition matched" path reaches the code after the `if`.
      branchEndItTypes.push(itTypeBefore);
      exitNarrowings.push(new Map([...this.currentNarrowings(), ...fallthroughNarrowings]));
    }

    const endIdx = out.length;
    for (const j of exitJumps) {
      (out[j] as { op: 'JUMP'; target: number }).target = endIdx;
    }

    this.currentItType = this.mergeItTypes(branchEndItTypes);
    
    // After the `if`, the enclosing scope knows exactly what holds on every
    // path that reaches the next statement (each arm that falls through, plus
    // the no-match path when there is no else). Arms ending in return / fail /
    // exit repeat / next repeat don't reach it. If no path reaches it, the
    // following code is unreachable and the map is left alone.
    if (exitNarrowings.length > 0) {
      const [first, ...rest] = exitNarrowings;
      const current = this.currentNarrowings();
      current.clear();
      for (const [name, type] of first) {
        const typeStr = typeToString(type);
        if (rest.every(m => { const t = m.get(name); return t !== undefined && typeToString(t) === typeStr; })) {
          current.set(name, type);
        }
      }
    }
  }

  private compileRepeat(
    stmt: RepeatStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    if (stmt.kind === 'times') {
      // Static type check on count.
      const countT = this.staticType(stmt.count, bindings);
      if (countT && !(countT.kind === 'scalar' && countT.name === 'number')) {
        throw new CompileError(
          `Type mismatch: 'repeat N times' requires a number, got ${typeToString(countT)}`,
        this.currentLoc);
      }
      // Literal-negative count: surface at compile time.
      if (stmt.count.type === 'NumberLiteral' && stmt.count.value < 0) {
        throw new CompileError(
          `repeat count cannot be negative, got ${stmt.count.value}`,
        this.currentLoc);
      }
      if (
        stmt.count.type === 'UnaryExpression' &&
        stmt.count.operator === '-' &&
        stmt.count.operand.type === 'NumberLiteral' &&
        stmt.count.operand.value > 0
      ) {
        throw new CompileError(
          `repeat count cannot be negative, got ${-stmt.count.operand.value}`,
        this.currentLoc);
      }
      const limit = this.freshName('limit');
      const counter = this.freshName('counter');

      this.compileExpr(stmt.count, out, bindings);
      this.emit(out, { op: 'STORE', name: limit });
      this.emit(out, { op: 'PUSH_INT', value: 0 });
      this.emit(out, { op: 'STORE', name: counter });

      this.emit(out, { op: 'LOAD', name: limit });
      this.emit(out, { op: 'PUSH_INT', value: 0 });
      this.emit(out, { op: 'LT' });
      const jifNegIdx = out.length;
      this.emit(out, { op: 'JUMP_IF_FALSE', target: -1 });
      this.emit(out, { op: 'ERROR', message: 'repeat count cannot be negative' });
      (out[jifNegIdx] as { op: 'JUMP_IF_FALSE'; target: number }).target = out.length;

      const topIdx = out.length;
      this.emit(out, { op: 'LOAD', name: counter });
      this.emit(out, { op: 'LOAD', name: limit });
      this.emit(out, { op: 'LT' });
      const jifEndIdx = out.length;
      this.emit(out, { op: 'JUMP_IF_FALSE', target: -1 });

      this.invalidateReplacedInLoop(stmt);
      const frame = { continueJumps: [] as number[], exitJumps: [] as number[] };
      this.loopStack.push(frame);
      const bodyScope = new Scope(bindings);
      for (const s of stmt.body) {
        this.compileStatement(s, out, bodyScope);
      }
      this.loopStack.pop();

      const continueIdx = out.length;
      this.emit(out, { op: 'LOAD', name: counter });
      this.emit(out, { op: 'PUSH_INT', value: 1 });
      this.emit(out, { op: 'ADD' });
      this.emit(out, { op: 'STORE', name: counter });
      this.emit(out, { op: 'JUMP', target: topIdx });
      const exitIdx = out.length;
      (out[jifEndIdx] as { op: 'JUMP_IF_FALSE'; target: number }).target = exitIdx;
      for (const j of frame.continueJumps) {
        (out[j] as { op: 'JUMP'; target: number }).target = continueIdx;
      }
      for (const j of frame.exitJumps) {
        (out[j] as { op: 'JUMP'; target: number }).target = exitIdx;
      }
      return;
    }

    if (stmt.kind === 'range') {
      const loopVar = stmt.varName;
      const isDownRange = stmt.direction === 'down';
      // Pre-check shadow against module top-level outer bindings.
      if (this.outerBindings.has(loopVar) && bindings !== this.topLevelBindings) {
        throw new CompileError(`Loop variable '${loopVar}' shadows outer binding`, this.currentLoc);
      }

      const limit = this.freshName('limit');

      // Validate step (if present) and determine whether a runtime check is needed.
      let stepIsKnownPositive = false;
      if (stmt.step !== undefined) {
        if (isDownRange) {
          throw new CompileError(
            `'repeat with ... from A down to B' does not support 'by' in v1`,
            this.currentLoc,
          );
        }
        const step = stmt.step;
        // Literal-positive or literal-non-positive detection.
        if (step.type === 'NumberLiteral') {
          if (step.value < 1) {
            throw new CompileError(
              `step in 'repeat' must be positive (at least 1), got ${step.value}`,
            this.currentLoc);
          }
          stepIsKnownPositive = true;
        } else if (
          step.type === 'UnaryExpression' &&
          step.operator === '-' &&
          step.operand.type === 'NumberLiteral'
        ) {
          throw new CompileError(
            `step in 'repeat' must be positive (at least 1), got ${-step.operand.value}`,
          this.currentLoc);
        } else {
          const st = this.staticType(step, bindings);
          if (st && !(st.kind === 'scalar' && st.name === 'number')) {
            throw new CompileError(
              `step in 'repeat' must be a number, got ${typeToString(st)}`,
            this.currentLoc);
          }
        }
      }

      // Declare loop var in the body's scope so its mangled name is fixed
      // before we emit the STOREs that initialize it.
      const bodyScope = new Scope(bindings);
      // declare() handles the shadow-against-ancestor check; remap the
      // error message to reuse "Loop variable" wording for consistency.
      let loopVarMangled: string;
      try {
        loopVarMangled = bodyScope.declare(loopVar, { kind: 'loop', type: { kind: 'scalar', name: 'number' } }, this.currentLoc);
        this.trackDeclaration(loopVar, loopVarMangled, 'loop', this.currentLoc);
      } catch (e) {
        if (e instanceof CompileError && /shadows outer binding|already declared/.test(e.message)) {
          throw new CompileError(`Loop variable '${loopVar}' shadows outer binding`, this.currentLoc);
        }
        throw e;
      }

      this.compileExpr(stmt.from, out, bindings);
      this.emit(out, { op: 'STORE', name: loopVarMangled });
      this.compileExpr(stmt.to, out, bindings);
      this.emit(out, { op: 'STORE', name: limit });

      let stepTmp: string | null = null;
      if (stmt.step !== undefined) {
        stepTmp = this.freshName('step');
        this.compileExpr(stmt.step, out, bindings);
        this.emit(out, { op: 'STORE', name: stepTmp });
        if (!stepIsKnownPositive) {
          // Runtime check: step >= 1, else raise.
          this.emit(out, { op: 'LOAD', name: stepTmp });
          this.emit(out, { op: 'PUSH_INT', value: 1 });
          this.emit(out, { op: 'LT' });
          const jifSkipIdx = out.length;
          this.emit(out, { op: 'JUMP_IF_FALSE', target: -1 });
          this.emit(out, {
            op: 'ERROR',
            message: `step in 'repeat' must be positive (at least 1)`,
          });
          (out[jifSkipIdx] as { op: 'JUMP_IF_FALSE'; target: number }).target = out.length;
        }
      }

      const topIdx = out.length;
      this.emit(out, { op: 'LOAD', name: loopVarMangled }, false);
      this.emit(out, { op: 'LOAD', name: limit });
      this.emit(out, { op: isDownRange ? 'GE' : 'LE' });
      const jifEndIdx = out.length;
      this.emit(out, { op: 'JUMP_IF_FALSE', target: -1 });

      this.invalidateReplacedInLoop(stmt);
      const frame = { continueJumps: [] as number[], exitJumps: [] as number[] };
      this.loopStack.push(frame);
      for (const s of stmt.body) {
        this.compileStatement(s, out, bodyScope);
      }
      this.loopStack.pop();

      const continueIdx = out.length;
      this.emit(out, { op: 'LOAD', name: loopVarMangled }, false);
      if (isDownRange) {
        this.emit(out, { op: 'PUSH_INT', value: 1 });
        this.emit(out, { op: 'SUB' });
      } else {
        if (stepTmp !== null) {
          this.emit(out, { op: 'LOAD', name: stepTmp });
        } else {
          this.emit(out, { op: 'PUSH_INT', value: 1 });
        }
        this.emit(out, { op: 'ADD' });
      }
      this.emit(out, { op: 'STORE', name: loopVarMangled });
      this.emit(out, { op: 'JUMP', target: topIdx });
      const exitIdx = out.length;
      (out[jifEndIdx] as { op: 'JUMP_IF_FALSE'; target: number }).target = exitIdx;
      for (const j of frame.continueJumps) {
        (out[j] as { op: 'JUMP'; target: number }).target = continueIdx;
      }
      for (const j of frame.exitJumps) {
        (out[j] as { op: 'JUMP'; target: number }).target = exitIdx;
      }
      this.emit(out, { op: 'DELETE', name: limit });
      if (stepTmp !== null) {
        this.emit(out, { op: 'DELETE', name: stepTmp });
      }
      return;
    }

    if (stmt.kind === 'forever') {
      const topIdx = out.length;
      this.invalidateReplacedInLoop(stmt);
      const frame = { continueJumps: [] as number[], exitJumps: [] as number[] };
      this.loopStack.push(frame);
      const bodyScope = new Scope(bindings);
      for (const s of stmt.body) {
        this.compileStatement(s, out, bodyScope);
      }
      this.loopStack.pop();
      const continueIdx = out.length;
      this.emit(out, { op: 'JUMP', target: topIdx });
      const exitIdx = out.length;
      for (const j of frame.continueJumps) {
        (out[j] as { op: 'JUMP'; target: number }).target = continueIdx;
      }
      for (const j of frame.exitJumps) {
        (out[j] as { op: 'JUMP'; target: number }).target = exitIdx;
      }
      return;
    }

    if (stmt.kind === 'list') {
      const loopVar = stmt.varName;
      if (this.outerBindings.has(loopVar) && bindings !== this.topLevelBindings) {
        throw new CompileError(`Loop variable '${loopVar}' shadows outer binding`, this.currentLoc);
      }

      // Determine element type if statically known.
      const lt = this.staticType(stmt.list, bindings);
      let elemType: ChatterType | undefined;
      if (lt) {
        if (lt.kind !== 'list' && lt.kind !== 'uniqueList') {
          throw new CompileError(
            `'repeat with x in ...' requires a list or unique list, got ${typeToString(lt)}`,
          this.currentLoc);
        }
        elemType = lt.element;
      }

      const listTmp = this.freshName('list');
      const idxTmp = this.freshName('idx');
      const lenTmp = this.freshName('len');

      const bodyScope = new Scope(bindings);
      let loopVarMangled: string;
      try {
        loopVarMangled = bodyScope.declare(loopVar, { kind: 'loop', type: elemType }, this.currentLoc);
        this.trackDeclaration(loopVar, loopVarMangled, 'loop', this.currentLoc);
      } catch (e) {
        if (e instanceof CompileError && /shadows outer binding|already declared/.test(e.message)) {
          throw new CompileError(`Loop variable '${loopVar}' shadows outer binding`, this.currentLoc);
        }
        throw e;
      }

      this.compileExpr(stmt.list, out, bindings);
      this.emit(out, { op: 'STORE', name: listTmp });
      this.emit(out, { op: 'LOAD', name: listTmp });
      this.emit(out, { op: 'LENGTH' });
      this.emit(out, { op: 'STORE', name: lenTmp });
      this.emit(out, { op: 'PUSH_INT', value: 1 });
      this.emit(out, { op: 'STORE', name: idxTmp });

      const topIdx = out.length;
      this.emit(out, { op: 'LOAD', name: idxTmp });
      this.emit(out, { op: 'LOAD', name: lenTmp });
      this.emit(out, { op: 'LE' });
      const jifEndIdx = out.length;
      this.emit(out, { op: 'JUMP_IF_FALSE', target: -1 });

      // Bind loop var to current element.
      this.emit(out, { op: 'LOAD', name: listTmp });
      this.emit(out, { op: 'LOAD', name: idxTmp });
      this.emit(out, { op: 'LIST_GET' });
      this.emit(out, { op: 'STORE', name: loopVarMangled });

      this.invalidateReplacedInLoop(stmt);
      const frame = { continueJumps: [] as number[], exitJumps: [] as number[] };
      this.loopStack.push(frame);
      for (const s of stmt.body) {
        this.compileStatement(s, out, bodyScope);
      }
      this.loopStack.pop();

      const continueIdx = out.length;
      this.emit(out, { op: 'LOAD', name: idxTmp });
      this.emit(out, { op: 'PUSH_INT', value: 1 });
      this.emit(out, { op: 'ADD' });
      this.emit(out, { op: 'STORE', name: idxTmp });
      this.emit(out, { op: 'JUMP', target: topIdx });
      const exitIdx = out.length;
      (out[jifEndIdx] as { op: 'JUMP_IF_FALSE'; target: number }).target = exitIdx;
      for (const j of frame.continueJumps) {
        (out[j] as { op: 'JUMP'; target: number }).target = continueIdx;
      }
      for (const j of frame.exitJumps) {
        (out[j] as { op: 'JUMP'; target: number }).target = exitIdx;
      }
      this.emit(out, { op: 'DELETE', name: listTmp });
      this.emit(out, { op: 'DELETE', name: idxTmp });
      this.emit(out, { op: 'DELETE', name: lenTmp });
      return;
    }

    // while
    // The condition runs again after each iteration.
    this.invalidateReplacedInLoop(stmt);
    const wct = this.staticType(stmt.condition, bindings);
    if (wct && !(wct.kind === 'scalar' && wct.name === 'boolean')) {
      throw new CompileError(
        `Type mismatch: 'repeat while' requires a boolean, got ${typeToString(wct)}`,
      this.currentLoc);
    }
    const topIdx = out.length;
    this.compileExpr(stmt.condition, out, bindings);
    const jifEndIdx = out.length;
    this.emit(out, { op: 'JUMP_IF_FALSE', target: -1 });
    const frame = { continueJumps: [] as number[], exitJumps: [] as number[] };
    this.loopStack.push(frame);
    const bodyScope = new Scope(bindings);
    // Optionals proven present by the condition (alone or in an `and` chain)
    // are narrowed in the body.
    this.pushNarrowingScope(this.narrowingsWhenTrue(stmt.condition, bindings));
    try {
      for (const s of stmt.body) {
        this.compileStatement(s, out, bodyScope);
      }
    } finally {
      this.popNarrowingScope();
    }
    this.loopStack.pop();
    const continueIdx = out.length;
    this.emit(out, { op: 'JUMP', target: topIdx });
    const exitIdx = out.length;
    (out[jifEndIdx] as { op: 'JUMP_IF_FALSE'; target: number }).target = exitIdx;
    for (const j of frame.continueJumps) {
      (out[j] as { op: 'JUMP'; target: number }).target = topIdx;
    }
    for (const j of frame.exitJumps) {
      (out[j] as { op: 'JUMP'; target: number }).target = exitIdx;
    }
    // continueIdx is emitted for symmetry but unused beyond the JUMP above.
    void continueIdx;
  }

  private compileReturn(
    stmt: ReturnStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const rt = this.currentFuncReturnType;
    if (rt === undefined) {
      throw new CompileError(`'return' outside of function body`, this.currentLoc);
    }
    if (rt === null) {
      // Void function
      if (stmt.value !== null) {
        throw new CompileError(
          `void function '${this.currentFuncName}' cannot return a value`,
        this.currentLoc);
      }
      this.emit(out, { op: 'PUSH_INT', value: 0 });
      this.emit(out, { op: 'RETURN' });
      return;
    }
    // Typed function
    if (stmt.value === null) {
      throw new CompileError(
        `typed function '${this.currentFuncName}' must return a ${typeToString(rt)}`,
      this.currentLoc);
    }
    if (stmt.precall) {
      const callRt = this.compilePrecall(stmt.precall, out, bindings);
      if (!this.canAssignToExpected(rt, callRt, stmt.value)) {
        throw new CompileError(
          `Type mismatch: function '${this.currentFuncName}' declared to return ${typeToString(rt)}, but return expression has type ${typeToString(callRt)}`,
          this.currentLoc,
        );
      }
      this.compileExprWithExpected(stmt.value, rt, out, bindings);
      this.emit(out, { op: 'RETURN' });
      return;
    }
    const st = this.staticType(stmt.value, bindings);
    if (!this.canAssignToExpected(rt, st, stmt.value)) {
      throw new CompileError(
        `Type mismatch: function '${this.currentFuncName}' declared to return ${typeToString(rt)}, but return expression has type ${st ? typeToString(st) : 'unknown'}`,
      this.currentLoc);
    }
    this.compileExprWithExpected(stmt.value, rt, out, bindings);
    if (st === null && rt.kind === 'scalar') {
      this.emit(out, {
        op: 'CHECK_TYPE',
        expected: rt.name,
        context: `function '${this.currentFuncName}' return value`,
      });
    }
    this.emit(out, { op: 'RETURN' });
  }


  /** Unify a generic struct field template with a concrete value type for make-inference. */
  private bindStructMakeTypeVars(
    template: ChatterType,
    concrete: ChatterType,
    bindings: Map<string, ChatterType>,
    structName: string,
  ): boolean {
    if (template.kind === 'typeVar') {
      const existing = bindings.get(template.name);
      if (existing && !typesEqual(existing, concrete)) {
        throw new CompileError(
          `Type mismatch: cannot bind ${template.name} to both ${typeToString(existing)} and ${typeToString(concrete)} (in 'make ${structName}')`,
          this.currentLoc,
        );
      }
      bindings.set(template.name, concrete);
      return true;
    }
    if (template.kind === 'optional' && concrete.kind !== 'optional') {
      return this.bindStructMakeTypeVars(template.element, concrete, bindings, structName);
    }
    if (template.kind !== concrete.kind) return false;
    switch (template.kind) {
      case 'scalar':
        return concrete.kind === 'scalar' && template.name === concrete.name;
      case 'struct':
      case 'mutableStruct':
        if (concrete.kind !== template.kind) return false;
        if (template.genericBase && concrete.genericBase && template.genericBase === concrete.genericBase && template.typeArgs && concrete.typeArgs) {
          if (template.typeArgs.length !== concrete.typeArgs.length) return false;
          for (let i = 0; i < template.typeArgs.length; i++) {
            if (!this.bindStructMakeTypeVars(template.typeArgs[i], concrete.typeArgs[i], bindings, structName)) return false;
          }
          return true;
        }
        if (!template.typeArgs || !concrete.typeArgs) {
          return template.mangled === concrete.mangled;
        }
        if (template.typeArgs.length !== concrete.typeArgs.length) return false;
        for (let i = 0; i < template.typeArgs.length; i++) {
          if (!this.bindStructMakeTypeVars(template.typeArgs[i], concrete.typeArgs[i], bindings, structName)) return false;
        }
        return true;
      case 'list':
        return concrete.kind === 'list' && this.bindStructMakeTypeVars(template.element, concrete.element, bindings, structName);
      case 'uniqueList':
        return concrete.kind === 'uniqueList' && this.bindStructMakeTypeVars(template.element, concrete.element, bindings, structName);
      case 'dict':
        return concrete.kind === 'dict' &&
          this.bindStructMakeTypeVars(template.keyType, concrete.keyType, bindings, structName) &&
          this.bindStructMakeTypeVars(template.valueType, concrete.valueType, bindings, structName);
      case 'optional':
        return concrete.kind === 'optional'
          ? this.bindStructMakeTypeVars(template.element, concrete.element, bindings, structName)
          : this.bindStructMakeTypeVars(template.element, concrete, bindings, structName);
    }
  }

  /** Validate make-fields and infer/cache the concrete StructInfo to emit. */
  private resolveMakeStruct(
    expr: MakeStructExpression,
    info: StructInfo,
    bindings: Scope,
  ): StructInfo {
    const provided = new Map<string, Expression>();
    for (const f of expr.fields) {
      if (provided.has(f.name)) {
        throw new CompileError(`duplicate field '${f.name}' in make ${expr.structName}`, this.currentLoc);
      }
      provided.set(f.name, f.value);
    }
    for (const f of expr.fields) {
      if (!info.fields.find(d => d.name === f.name)) {
        throw new CompileError(`struct '${expr.structName}' has no field '${f.name}'`, this.currentLoc);
      }
    }
    for (const decl of info.fields) {
      if (!provided.has(decl.name)) {
        throw new CompileError(`make ${expr.structName} missing field '${decl.name}'`, this.currentLoc);
      }
    }

    const typeVars = info.typeVars ?? [];
    if (typeVars.length === 0) {
      for (const decl of info.fields) {
        const value = provided.get(decl.name)!;
        const vt = this.staticType(value, bindings);
        if (!this.canAssignToExpected(decl.type, vt, value)) {
          throw new CompileError(
            `Type mismatch: field '${decl.name}' of struct '${expr.structName}' expects ${typeToString(decl.type)}, got ${vt ? typeToString(vt) : 'unknown'}`,
            this.currentLoc,
          );
        }
      }
      return info;
    }

    const inferred = new Map<string, ChatterType>();
    for (const decl of info.fields) {
      const vt = this.staticType(provided.get(decl.name)!, bindings);
      if (vt === null) continue;
      if (!this.bindStructMakeTypeVars(decl.type, vt, inferred, expr.structName)) {
        throw new CompileError(
          `Type mismatch: field '${decl.name}' of struct '${expr.structName}' expects ${typeToString(decl.type)}, got ${typeToString(vt)}`,
          this.currentLoc,
        );
      }
    }
    for (const tv of typeVars) {
      if (!inferred.has(tv)) {
        throw new CompileError(`cannot infer type variable '${tv}' in make ${expr.structName}`, this.currentLoc);
      }
    }
    const args = typeVars.map(tv => inferred.get(tv)!);
    const st = this.genericStructType(info, args) as Extract<ChatterType, { kind: 'struct' | 'mutableStruct' }>;
    const concrete = this.structInfoForMangled(st.mangled);
    if (!concrete) {
      if (this.inGenericValidation && this.typeContainsTypeVar(st)) {
        const tvBindings = new Map<string, ChatterType>();
        typeVars.forEach((tv, i) => tvBindings.set(tv, args[i]));
        return {
          ...info,
          mangled: st.mangled,
          fields: info.fields.map(f => ({ name: f.name, type: substituteTypeVars(f.type, tvBindings) })),
          typeVars: [],
          typeArgs: args,
        };
      }
      throw new CompileError(`internal error: missing generic struct instance '${expr.structName}'`, this.currentLoc);
    }
    return concrete;
  }

  private compileExpr(
    expr: Expression,
    out: Instruction[],
    bindings: Scope,
  ): void {
    this.locStack.push(locOf(expr) ?? this.currentLoc);
    try {
      this.compileExprInner(expr, out, bindings);
    } finally {
      this.locStack.pop();
    }
  }

  private compileExprInner(
    expr: Expression,
    out: Instruction[],
    bindings: Scope,
  ): void {
    switch (expr.type) {
      case 'NumberLiteral':
        this.emit(out, { op: 'PUSH_INT', value: expr.value });
        break;
      case 'StringLiteral':
        this.emit(out, { op: 'PUSH_STR', value: expr.value });
        break;
      case 'BooleanLiteral':
        this.emit(out, { op: 'PUSH_BOOL', value: expr.value });
        break;
      case 'NoneLiteral': {
        const explicit = this.explicitNoneType(expr);
        if (explicit && explicit.kind === 'optional') {
          this.emit(out, { op: 'PUSH_NONE', element: explicit.element });
          break;
        }
        throw new CompileError("cannot infer type of none — give it a type with 'empty optional T' (e.g. 'empty optional number')", this.currentLoc);
      }
      case 'IdentifierExpression':
        if (expr.name === 'accumulator') {
          if (this.hofAccStack.length === 0) {
            throw new CompileError(
              `'accumulator' can only be used inside a reduce body`,
            this.currentLoc);
          }
          this.emit(out, { op: 'LOAD', name: this.hofAccStack[this.hofAccStack.length - 1].local });
          break;
        }
        if (this.functionReturnTypes.get(expr.name) === null) {
          throw new CompileError(
            `void function '${expr.name}' cannot be used as a value`,
          this.currentLoc);
        }
        const scopeInfo = bindings.lookup(expr.name);
        if (!this.functionReturnTypes.has(expr.name)
            && !scopeInfo
            && !this.outerBindings.has(expr.name)) {
          throw new CompileError(
            `Undefined variable: '${expr.name}'`,
          this.currentLoc);
        }
        const loadName = scopeInfo?.mangled ?? expr.name;
        this.emit(out, { op: 'LOAD', name: loadName });
        if (this.getNarrowedType(expr.name)) this.emit(out, { op: 'UNWRAP_OPTIONAL' });
        break;
      case 'ItExpression':
        if (this.hofItStack.length > 0) {
          this.emit(out, { op: 'LOAD', name: this.hofItStack[this.hofItStack.length - 1].local });
        } else {
          this.emit(out, { op: 'LOAD_IT' });
        }
        if (this.getNarrowedType('__it__')) this.emit(out, { op: 'UNWRAP_OPTIONAL' });
        break;
      case 'BinaryExpression':
        this.compileBinary(expr, out, bindings);
        break;
      case 'UnaryExpression':
        if (expr.operator === '-') {
          const t = this.staticType(expr.operand, bindings);
          if (t && !(t.kind === 'scalar' && t.name === 'number')) {
            throw new CompileError(
              `unary '-' requires number, got ${typeToString(t)}`,
            this.currentLoc);
          }
          this.emit(out, { op: 'PUSH_INT', value: 0 });
          this.compileExpr(expr.operand, out, bindings);
          this.emit(out, { op: 'SUB' });
        } else {
          const t = this.staticType(expr.operand, bindings);
          if (t && !(t.kind === 'scalar' && t.name === 'boolean')) {
            throw new CompileError(
              `Type mismatch: 'not' requires a boolean, got ${typeToString(t)}`,
            this.currentLoc);
          }
          this.compileExpr(expr.operand, out, bindings);
          this.emit(out, { op: 'NOT' });
        }
        break;
      case 'CallStatement': {
        const genInfo = this.genericFunctions.get(expr.name);
        if (genInfo !== undefined) {
          if (!genInfo.returnType) {
            throw new CompileError(
              `void function '${expr.name}' cannot be used as a value`,
              this.currentLoc,
            );
          }
          this.compileGenericCallStmt(expr, genInfo, out, bindings);
          break;
        }
        const rt = this.functionReturnTypes.get(expr.name);
        if (rt === null) {
          throw new CompileError(
            `void function '${expr.name}' cannot be used as a value`,
          this.currentLoc);
        }
        this.compileCallStmt(expr, out, bindings);
        break;
      }
      case 'ListLiteral':
        this.compileListLiteral(expr, out, bindings);
        break;
      case 'UniqueListLiteral':
        this.compileUniqueListLiteral(expr, out, bindings);
        break;
      case 'DictionaryLiteral':
        this.compileDictionaryLiteral(expr, out, bindings);
        break;
      case 'EmptyAliasLiteral': {
        const t = this.resolveEmptyAlias((expr as any).name, this.currentLoc);
        if (t.kind === 'list') {
          this.emit(out, { op: 'MAKE_EMPTY_LIST', elementType: t.element });
        } else if (t.kind === 'uniqueList') {
          this.emit(out, { op: 'MAKE_EMPTY_UNIQUE_LIST', elementType: t.element });
        } else if (t.kind === 'optional') {
          this.emit(out, { op: 'PUSH_NONE', element: t.element });
        } else {
          this.emit(out, { op: 'MAKE_EMPTY_DICT', keyType: (t as any).keyType, valueType: (t as any).valueType });
        }
        break;
      }
      case 'DictGetExpression':
        this.compileDictGet(expr, out, bindings);
        break;
      case 'ItemAccessExpression': {
        const tt = this.staticType(expr.target, bindings);
        if (tt !== null && tt.kind === 'uniqueList') {
          throw new CompileError(
            `'item N of X' is a list operation; unique lists do not support random access`,
          this.currentLoc);
        }
        if (containsEndSentinel(expr.index)) {
          const tgtTmp = this.freshName('tgt');
          const lenTmp = this.freshName('len');
          this.compileExpr(expr.target, out, bindings);
          this.emit(out, { op: 'STORE', name: tgtTmp });
          this.emit(out, { op: 'LOAD', name: tgtTmp });
          this.emit(out, { op: 'LENGTH' });
          this.emit(out, { op: 'STORE', name: lenTmp });
          this.emit(out, { op: 'LOAD', name: tgtTmp });
          this.endLenTmpStack.push(lenTmp);
          this.compileExpr(expr.index, out, bindings);
          this.endLenTmpStack.pop();
          this.emit(out, { op: 'LIST_GET' });
          this.emit(out, { op: 'DELETE', name: tgtTmp });
          this.emit(out, { op: 'DELETE', name: lenTmp });
        } else {
          this.compileExpr(expr.target, out, bindings);
          this.compileExpr(expr.index, out, bindings);
          this.emit(out, { op: 'LIST_GET' });
        }
        break;
      }
      case 'LastItemExpression': {
        const tt = this.staticType(expr.target, bindings);
        if (tt !== null && tt.kind === 'uniqueList') {
          throw new CompileError(
            `'last item of X' is a list operation; unique lists do not support random access`,
          this.currentLoc);
        }
        // LOAD list; LENGTH; LIST_GET — but we need the list twice.
        // Use a fresh temp.
        const tmp = this.freshName('last');
        this.compileExpr(expr.target, out, bindings);
        this.emit(out, { op: 'STORE', name: tmp });
        this.emit(out, { op: 'LOAD', name: tmp });
        this.emit(out, { op: 'LOAD', name: tmp });
        this.emit(out, { op: 'LENGTH' });
        this.emit(out, { op: 'LIST_GET' });
        this.emit(out, { op: 'DELETE', name: tmp });
        break;
      }
      case 'LengthExpression': {
        const tt = this.staticType(expr.target, bindings);
        if (tt && (tt.kind === 'struct' || tt.kind === 'mutableStruct')) {
          const info = this.structInfoForType(tt);
          const field = info?.fields.find(d => d.name === 'length');
          if (!field) {
            throw new CompileError(
              `'length of' requires a list or string or dictionary, got ${typeToString(tt)}`,
            this.currentLoc);
          }
          this.compileExpr(expr.target, out, bindings);
          this.emit(out, { op: tt.kind === 'mutableStruct' ? 'MUTABLE_STRUCT_GET' : 'STRUCT_GET', fieldName: 'length' } as InstructionKind);
          break;
        }
        if (tt !== null
            && !(tt.kind === 'scalar' && tt.name === 'string')
            && tt.kind !== 'list'
            && tt.kind !== 'uniqueList'
            && tt.kind !== 'dict') {
          throw new CompileError(
            `'length of' requires a list or string or dictionary, got ${typeToString(tt)}`,
          this.currentLoc);
        }
        this.compileExpr(expr.target, out, bindings);
        this.emit(out, { op: 'LENGTH' });
        break;
      }
      case 'CharacterAccessExpression': {
        const tt = this.staticType(expr.target, bindings);
        if (tt !== null && !(tt.kind === 'scalar' && tt.name === 'string')) {
          throw new CompileError(
            `'character N of' requires a string, got ${typeToString(tt)}`,
          this.currentLoc);
        }
        if (containsEndSentinel(expr.index)) {
          const tgtTmp = this.freshName('tgt');
          const lenTmp = this.freshName('len');
          this.compileExpr(expr.target, out, bindings);
          this.emit(out, { op: 'STORE', name: tgtTmp });
          this.emit(out, { op: 'LOAD', name: tgtTmp });
          this.emit(out, { op: 'LENGTH' });
          this.emit(out, { op: 'STORE', name: lenTmp });
          this.emit(out, { op: 'LOAD', name: tgtTmp });
          this.endLenTmpStack.push(lenTmp);
          this.compileExpr(expr.index, out, bindings);
          this.endLenTmpStack.pop();
          this.emit(out, { op: 'STR_CHAR_AT' });
          this.emit(out, { op: 'DELETE', name: tgtTmp });
          this.emit(out, { op: 'DELETE', name: lenTmp });
        } else {
          this.compileExpr(expr.target, out, bindings);
          this.compileExpr(expr.index, out, bindings);
          this.emit(out, { op: 'STR_CHAR_AT' });
        }
        break;
      }
      case 'LastCharacterExpression': {
        const tt = this.staticType(expr.target, bindings);
        if (tt !== null && !(tt.kind === 'scalar' && tt.name === 'string')) {
          throw new CompileError(
            `'last character of' requires a string, got ${typeToString(tt)}`,
          this.currentLoc);
        }
        const tmp = this.freshName('lastch');
        this.compileExpr(expr.target, out, bindings);
        this.emit(out, { op: 'STORE', name: tmp });
        this.emit(out, { op: 'LOAD', name: tmp });
        this.emit(out, { op: 'LOAD', name: tmp });
        this.emit(out, { op: 'LENGTH' });
        this.emit(out, { op: 'STR_CHAR_AT' });
        this.emit(out, { op: 'DELETE', name: tmp });
        break;
      }
      case 'SubstringExpression': {
        const tt = this.staticType(expr.target, bindings);
        if (tt !== null && !(tt.kind === 'scalar' && tt.name === 'string')) {
          throw new CompileError(
            `'characters A to B of' requires a string, got ${typeToString(tt)}`,
          this.currentLoc);
        }
        if (containsEndSentinel(expr.from) || containsEndSentinel(expr.to)) {
          const tgtTmp = this.freshName('tgt');
          const lenTmp = this.freshName('len');
          this.compileExpr(expr.target, out, bindings);
          this.emit(out, { op: 'STORE', name: tgtTmp });
          this.emit(out, { op: 'LOAD', name: tgtTmp });
          this.emit(out, { op: 'LENGTH' });
          this.emit(out, { op: 'STORE', name: lenTmp });
          this.emit(out, { op: 'LOAD', name: tgtTmp });
          this.endLenTmpStack.push(lenTmp);
          this.compileExpr(expr.from, out, bindings);
          this.compileExpr(expr.to, out, bindings);
          this.endLenTmpStack.pop();
          this.emit(out, { op: 'STR_SUBSTRING' });
          this.emit(out, { op: 'DELETE', name: tgtTmp });
          this.emit(out, { op: 'DELETE', name: lenTmp });
        } else {
          this.compileExpr(expr.target, out, bindings);
          this.compileExpr(expr.from, out, bindings);
          this.compileExpr(expr.to, out, bindings);
          this.emit(out, { op: 'STR_SUBSTRING' });
        }
        break;
      }
      case 'ListSliceExpression': {
        const tt = this.staticType(expr.target, bindings);
        if (tt !== null && tt.kind === 'uniqueList') {
          throw new CompileError(
            `'items A to B of' cannot be used on a unique list (no random access)`,
          this.currentLoc);
        }
        if (tt !== null && tt.kind !== 'list') {
          throw new CompileError(
            `'items A to B of' requires a list, got ${typeToString(tt)}`,
          this.currentLoc);
        }
        const ft = this.staticType(expr.from, bindings);
        if (ft !== null && !(ft.kind === 'scalar' && ft.name === 'number')) {
          throw new CompileError(
            `'items A to B of' requires a number index, got ${typeToString(ft)}`,
          this.currentLoc);
        }
        const tt2 = this.staticType(expr.to, bindings);
        if (tt2 !== null && !(tt2.kind === 'scalar' && tt2.name === 'number')) {
          throw new CompileError(
            `'items A to B of' requires a number index, got ${typeToString(tt2)}`,
          this.currentLoc);
        }
        if (containsEndSentinel(expr.from) || containsEndSentinel(expr.to)) {
          const tgtTmp = this.freshName('tgt');
          const lenTmp = this.freshName('len');
          this.compileExpr(expr.target, out, bindings);
          this.emit(out, { op: 'STORE', name: tgtTmp });
          this.emit(out, { op: 'LOAD', name: tgtTmp });
          this.emit(out, { op: 'LENGTH' });
          this.emit(out, { op: 'STORE', name: lenTmp });
          this.emit(out, { op: 'LOAD', name: tgtTmp });
          this.endLenTmpStack.push(lenTmp);
          this.compileExpr(expr.from, out, bindings);
          this.compileExpr(expr.to, out, bindings);
          this.endLenTmpStack.pop();
          this.emit(out, { op: 'LIST_SUBLIST' });
          this.emit(out, { op: 'DELETE', name: tgtTmp });
          this.emit(out, { op: 'DELETE', name: lenTmp });
        } else {
          this.compileExpr(expr.target, out, bindings);
          this.compileExpr(expr.from, out, bindings);
          this.compileExpr(expr.to, out, bindings);
          this.emit(out, { op: 'LIST_SUBLIST' });
        }
        break;
      }
      case 'EndIndexSentinel': {
        if (this.endLenTmpStack.length === 0) {
          throw new CompileError(
            `'end' can only be used inside an index slot of 'character', 'characters', or 'item'`,
          this.currentLoc);
        }
        const name = this.endLenTmpStack[this.endLenTmpStack.length - 1];
        this.emit(out, { op: 'LOAD', name });
        break;
      }
      case 'ReadFileLinesExpression': {
        const pt = this.staticType(expr.path, bindings);
        if (pt && !(pt.kind === 'scalar' && pt.name === 'string')) {
          throw new CompileError(
            `'lines of file' requires a string path, got ${typeToString(pt)}`,
          this.currentLoc);
        }
        this.compileExpr(expr.path, out, bindings);
        this.emit(out, { op: 'READ_FILE_LINES' });
        break;
      }
      case 'CodeOfExpression': {
        const tt = this.staticType(expr.target, bindings);
        if (tt !== null && !(tt.kind === 'scalar' && tt.name === 'string')) {
          throw new CompileError(
            `'code of' requires a string, got ${typeToString(tt)}`,
          this.currentLoc);
        }
        this.compileExpr(expr.target, out, bindings);
        this.emit(out, { op: 'CHAR_CODE' });
        break;
      }
      case 'CharacterFromCodeExpression': {
        const tt = this.staticType(expr.code, bindings);
        if (tt !== null && !(tt.kind === 'scalar' && tt.name === 'number')) {
          throw new CompileError(
            `'character of' requires a number, got ${typeToString(tt)}`,
          this.currentLoc);
        }
        this.compileExpr(expr.code, out, bindings);
        this.emit(out, { op: 'CHAR_FROM_CODE' });
        break;
      }
      case 'IsCharClassExpression': {
        const tt = this.staticType(expr.target, bindings);
        if (tt !== null && !(tt.kind === 'scalar' && tt.name === 'string')) {
          const article = expr.charClass === 'whitespace' ? '' : 'a ';
          throw new CompileError(
            `'is ${article}${expr.charClass}' requires a string, got ${typeToString(tt)}`,
          this.currentLoc);
        }
        this.compileExpr(expr.target, out, bindings);
        switch (expr.charClass) {
          case 'digit':      this.emit(out, { op: 'IS_DIGIT' }); break;
          case 'letter':     this.emit(out, { op: 'IS_LETTER' }); break;
          case 'whitespace': this.emit(out, { op: 'IS_WHITESPACE' }); break;
        }
        break;
      }
      case 'IsEmptyExpression': {
        const tt = this.staticType(expr.target, bindings);
        // A struct with a number `length` field is empty when that field is 0
        // (parallel to `length of` reading the field). Decided statically,
        // like `length of`: an unknown-typed struct falls through to IS_EMPTY.
        if (tt && (tt.kind === 'struct' || tt.kind === 'mutableStruct')) {
          const info = this.structInfoForType(tt);
          const field = info?.fields.find(d => d.name === 'length');
          if (!field) {
            throw new CompileError(
              `'is empty' requires a string, list, or dictionary, got ${typeToString(tt)}`
                + ` — a struct needs a 'length' field to be tested with 'is empty'`,
            this.currentLoc);
          }
          if (!(field.type.kind === 'scalar' && field.type.name === 'number')) {
            throw new CompileError(
              `'is empty' on ${typeToString(tt)} requires its 'length' field to be a number, got ${typeToString(field.type)}`,
            this.currentLoc);
          }
          this.compileExpr(expr.target, out, bindings);
          this.emit(out, { op: tt.kind === 'mutableStruct' ? 'MUTABLE_STRUCT_GET' : 'STRUCT_GET', fieldName: 'length' } as InstructionKind);
          this.emit(out, { op: 'PUSH_INT', value: 0 });
          this.emit(out, { op: 'EQ' });
          break;
        }
        if (tt !== null
            && !(tt.kind === 'scalar' && tt.name === 'string')
            && tt.kind !== 'list'
            && tt.kind !== 'uniqueList'
            && tt.kind !== 'dict') {
          throw new CompileError(
            `'is empty' requires a string, list, or dictionary, got ${typeToString(tt)}`
              + (tt.kind === 'optional' ? ` — use 'is none' to test whether an optional is absent` : ''),
          this.currentLoc);
        }
        this.compileExpr(expr.target, out, bindings);
        this.emit(out, { op: 'IS_EMPTY' });
        break;
      }
      case 'MakeStructExpression': {
        const info = this.structs.get(expr.structName);
        if (!info) {
          throw new CompileError(`unknown struct '${expr.structName}'`, this.currentLoc);
        }
        const concreteInfo = this.resolveMakeStruct(expr, info, bindings);
        const provided = new Map(expr.fields.map(f => [f.name, f.value] as const));
        const fieldNames: string[] = [];
        for (const decl of concreteInfo.fields) {
          this.compileExprWithExpected(provided.get(decl.name)!, decl.type, out, bindings);
          fieldNames.push(decl.name);
        }
        this.emit(out, { op: concreteInfo.mutable ? 'MAKE_MUTABLE_STRUCT' : 'MAKE_STRUCT', typeName: concreteInfo.mangled, fieldNames } as InstructionKind);
        break;
      }
      case 'FieldAccessExpression': {
        const tt = this.staticType(expr.target, bindings);
        // Dictionary `keys of D` / `values of D` lowering when target is a known dict.
        if (tt && tt.kind === 'dict') {
          if (expr.fieldName === 'keys') {
            this.compileExpr(expr.target, out, bindings);
            this.emit(out, { op: 'DICT_KEYS' });
            break;
          }
          if (expr.fieldName === 'values') {
            this.compileExpr(expr.target, out, bindings);
            this.emit(out, { op: 'DICT_VALUES' });
            break;
          }
          throw new CompileError(
            `dictionary has no field '${expr.fieldName}' (use 'keys of', 'values of', or 'value of K in')`,
          this.currentLoc);
        }
        if (tt !== null && tt.kind !== 'struct' && tt.kind !== 'mutableStruct') {
          throw new CompileError(
            `field access requires a struct, got ${typeToString(tt)}`,
          this.currentLoc);
        }
        if (tt && (tt.kind === 'struct' || tt.kind === 'mutableStruct')) {
          // Look up info by mangled to validate field exists.
          const info = this.structInfoForType(tt)
          if (info && !info.fields.find(d => d.name === expr.fieldName)) {
            throw new CompileError(
              `struct '${unmangleTypeName(tt.mangled)}' has no field '${expr.fieldName}'`,
            this.currentLoc);
          }
        }
        this.compileExpr(expr.target, out, bindings);
        this.emit(out, { op: tt?.kind === 'mutableStruct' ? 'MUTABLE_STRUCT_GET' : 'STRUCT_GET', fieldName: expr.fieldName } as InstructionKind);
        break;
      }
      case 'StructWithExpression': {
        const tt = this.staticType(expr.target, bindings);
        if (tt !== null && tt.kind !== 'struct' && tt.kind !== 'mutableStruct') {
          throw new CompileError(
            `'with' requires a struct, got ${typeToString(tt)}`,
          this.currentLoc);
        }
        let info: StructInfo | undefined;
        if (tt && (tt.kind === 'struct' || tt.kind === 'mutableStruct')) {
          info = this.structInfoForType(tt);
        }
        const seenU = new Set<string>();
        for (const u of expr.updates) {
          if (seenU.has(u.name)) {
            throw new CompileError(
              `duplicate update for field '${u.name}'`,
            this.currentLoc);
          }
          seenU.add(u.name);
          if (info) {
            const decl = info.fields.find(d => d.name === u.name);
            if (!decl) {
              throw new CompileError(
                `struct '${unmangleTypeName(info.mangled)}' has no field '${u.name}'`,
              this.currentLoc);
            }
            const vt = this.staticType(u.value, bindings);
            if (!this.canAssignToExpected(decl.type, vt, u.value)) {
              throw new CompileError(
                `Type mismatch: cannot update '${u.name}' from ${typeToString(decl.type)} to ${vt ? typeToString(vt) : 'unknown'}`,
              this.currentLoc);
            }
          }
        }
        this.compileExpr(expr.target, out, bindings);
        const fieldNames: string[] = [];
        for (const u of expr.updates) {
          const decl = info?.fields.find(d => d.name === u.name);
          if (decl) this.compileExprWithExpected(u.value, decl.type, out, bindings);
          else this.compileExpr(u.value, out, bindings);
          fieldNames.push(u.name);
        }
        this.emit(out, { op: tt?.kind === 'mutableStruct' ? 'MUTABLE_STRUCT_WITH' : 'STRUCT_WITH', fieldNames } as InstructionKind);
        break;
      }
      case 'MapExpression':
        this.compileMap(expr, out, bindings);
        break;
      case 'FilterExpression':
        this.compileFilter(expr, out, bindings);
        break;
      case 'ReduceExpression':
        this.compileReduce(expr, out, bindings);
        break;
    }
  }

  // Helper: extract the element type of a list/uniqueList ChatterType as a ChatterType.
  private listElementType(lt: ChatterType | null): ChatterType | undefined {
    if (!lt || (lt.kind !== 'list' && lt.kind !== 'uniqueList')) return undefined;
    return lt.element;
  }

  // Push HOF body context (set inHofBody=true so nested HOFs are detected).
  private withHofBody<T>(fn: () => T): T {
    const prev = this.inHofBody;
    this.inHofBody = true;
    try { return fn(); } finally { this.inHofBody = prev; }
  }

  // Common loop scaffold: compile <expr.list> into a temp; iterate with idx;
  // bind `it` to the current element; call `body` to emit the per-iteration body.
  // Cleans up temps on exit. Returns names of created temps for the caller to
  // emit additional DELETEs if needed.
  private compileHofLoop(
    listExpr: Expression,
    elemType: ChatterType | undefined,
    out: Instruction[],
    bindings: Scope,
    body: (itLocal: string) => void,
    onSourceStored?: (listTmp: string) => void,
  ): { listTmp: string; idxTmp: string; lenTmp: string; itTmp: string } {
    const listTmp = this.freshName('hof_list');
    const idxTmp = this.freshName('hof_idx');
    const lenTmp = this.freshName('hof_len');
    const itTmp = this.freshName('hof_it');

    this.compileExpr(listExpr, out, bindings);
    this.emit(out, { op: 'STORE', name: listTmp });
    if (onSourceStored) onSourceStored(listTmp);
    this.emit(out, { op: 'LOAD', name: listTmp });
    this.emit(out, { op: 'LENGTH' });
    this.emit(out, { op: 'STORE', name: lenTmp });
    this.emit(out, { op: 'PUSH_INT', value: 1 });
    this.emit(out, { op: 'STORE', name: idxTmp });

    const topIdx = out.length;
    this.emit(out, { op: 'LOAD', name: idxTmp });
    this.emit(out, { op: 'LOAD', name: lenTmp });
    this.emit(out, { op: 'LE' });
    const jifEndIdx = out.length;
    this.emit(out, { op: 'JUMP_IF_FALSE', target: -1 });

    // Load current element into the synthesized `it` local.
    this.emit(out, { op: 'LOAD', name: listTmp });
    this.emit(out, { op: 'LOAD', name: idxTmp });
    this.emit(out, { op: 'LIST_GET' });
    this.emit(out, { op: 'STORE', name: itTmp });

    this.pushHofIt({ local: itTmp, type: elemType });
    try {
      this.withHofBody(() => body(itTmp));
    } finally {
      this.popHofIt();
    }

    this.emit(out, { op: 'LOAD', name: idxTmp });
    this.emit(out, { op: 'PUSH_INT', value: 1 });
    this.emit(out, { op: 'ADD' });
    this.emit(out, { op: 'STORE', name: idxTmp });
    this.emit(out, { op: 'JUMP', target: topIdx });
    const exitIdx = out.length;
    (out[jifEndIdx] as { op: 'JUMP_IF_FALSE'; target: number }).target = exitIdx;

    this.emit(out, { op: 'DELETE', name: itTmp });
    this.emit(out, { op: 'DELETE', name: idxTmp });
    this.emit(out, { op: 'DELETE', name: lenTmp });
    return { listTmp, idxTmp, lenTmp, itTmp };
  }

  private compileSort(
    stmt: SortStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    if (this.inHofBody) {
      throw new CompileError(
        `cannot nest higher-order list operations`,
      this.currentLoc);
    }
    for (const k of stmt.keys) {
      this.validateHofResultOfSlot(k.key);
    }
    const lt = this.staticType(stmt.list, bindings);
    if (lt && lt.kind !== 'list') {
      throw new CompileError(
        `'sort' requires a list, got ${typeToString(lt)}`,
      this.currentLoc);
    }
    const elemType = this.listElementType(lt);

    // Plain `sort xs [ascending|descending]` (single key, no `by`).
    if (stmt.keys.length === 1 && stmt.keys[0].key === undefined) {
      if (lt && lt.kind === 'list') {
        if (!(lt.element.kind === 'scalar' && (lt.element.name === 'number' || lt.element.name === 'string' || lt.element.name === 'boolean'))) {
          throw new CompileError(
            `'sort' without 'by KEY' requires a list of number, string, or boolean, got ${typeToString(lt)}`,
          this.currentLoc);
        }
      }
      const listTmp = this.freshName('sort_list');
      this.compileExpr(stmt.list, out, bindings);
      this.emit(out, { op: 'STORE', name: listTmp });
      this.emit(out, { op: 'LOAD', name: listTmp });
      this.emit(out, { op: 'SORT_LIST', byKey: false, descending: stmt.keys[0].descending });
      this.emit(out, { op: 'LOAD', name: listTmp });
      this.storeIt(lt, out);
      this.emit(out, { op: 'DELETE', name: listTmp });
      return;
    }

    // Validate each key's static type.
    const validateKey = (keyExpr: Expression): void => {
      this.pushHofIt({ local: '__sort_key_probe__', type: elemType });
      let keyType: ChatterType | null;
      try {
        keyType = this.withHofBody(() => this.staticType(keyExpr, bindings));
      } finally { this.popHofIt(); }
      if (keyType === null) {
        throw new CompileError(
          `cannot determine static type of 'sort by KEY' expression; consider using a typed function call`,
        this.currentLoc);
      }
      if (keyType.kind !== 'scalar' || (keyType.name !== 'number' && keyType.name !== 'string' && keyType.name !== 'boolean')) {
        throw new CompileError(
          `'sort by KEY' requires KEY to be number, string, or boolean, got ${typeToString(keyType)}`,
        this.currentLoc);
      }
      return;
    };
    for (const k of stmt.keys) validateKey(k.key!);

    // Single-key path: build keys list once, single SORT_LIST pass.
    if (stmt.keys.length === 1) {
      const onlyKey = stmt.keys[0];
      const keysTmp = this.freshName('hof_keys');
      // Determine key type for the keys list element.
      this.pushHofIt({ local: '__sort_key_probe__', type: elemType });
      let keyType: ChatterType;
      try {
        keyType = this.withHofBody(() => this.staticType(onlyKey.key!, bindings))!;
      } finally { this.popHofIt(); }
      this.emit(out, { op: 'MAKE_EMPTY_LIST', elementType: keyType });
      this.emit(out, { op: 'STORE', name: keysTmp });
      const tmps = this.compileHofLoop(stmt.list, elemType, out, bindings, () => {
        this.emit(out, { op: 'LOAD', name: keysTmp });
        this.compileExpr(onlyKey.key!, out, bindings);
        this.emit(out, { op: 'LIST_APPEND' });
      });
      this.emit(out, { op: 'LOAD', name: tmps.listTmp });
      this.emit(out, { op: 'LOAD', name: keysTmp });
      this.emit(out, { op: 'SORT_LIST', byKey: true, descending: onlyKey.descending });
      this.emit(out, { op: 'LOAD', name: tmps.listTmp });
      this.storeIt(lt, out);
      this.emit(out, { op: 'DELETE', name: tmps.listTmp });
      this.emit(out, { op: 'DELETE', name: keysTmp });
      return;
    }

    // Multi-key path: lower to N stable single-key SORT_LIST passes in
    // REVERSE order of significance. Compile the source list once into a
    // shared temp so each pass sees the (now-reordered) same list.
    const sharedListTmp = this.freshName('hof_list');
    this.compileExpr(stmt.list, out, bindings);
    this.emit(out, { op: 'STORE', name: sharedListTmp });

    for (let i = stmt.keys.length - 1; i >= 0; i--) {
      const keyEntry = stmt.keys[i];
      // Re-derive key type for the keys list element type.
      this.pushHofIt({ local: '__sort_key_probe__', type: elemType });
      let keyType: ChatterType;
      try {
        keyType = this.withHofBody(() => this.staticType(keyEntry.key!, bindings))!;
      } finally { this.popHofIt(); }

      const keysTmp = this.freshName('hof_keys');
      this.emit(out, { op: 'MAKE_EMPTY_LIST', elementType: keyType });
      this.emit(out, { op: 'STORE', name: keysTmp });

      // Iterate the (possibly reordered) sharedListTmp without re-compiling
      // the list expression. We inline a small loop here mirroring
      // compileHofLoop, but reading from sharedListTmp directly.
      const idxTmp = this.freshName('hof_idx');
      const lenTmp = this.freshName('hof_len');
      const itTmp = this.freshName('hof_it');
      this.emit(out, { op: 'LOAD', name: sharedListTmp });
      this.emit(out, { op: 'LENGTH' });
      this.emit(out, { op: 'STORE', name: lenTmp });
      this.emit(out, { op: 'PUSH_INT', value: 1 });
      this.emit(out, { op: 'STORE', name: idxTmp });
      const topIdx = out.length;
      this.emit(out, { op: 'LOAD', name: idxTmp });
      this.emit(out, { op: 'LOAD', name: lenTmp });
      this.emit(out, { op: 'LE' });
      const jifEndIdx = out.length;
      this.emit(out, { op: 'JUMP_IF_FALSE', target: -1 });
      this.emit(out, { op: 'LOAD', name: sharedListTmp });
      this.emit(out, { op: 'LOAD', name: idxTmp });
      this.emit(out, { op: 'LIST_GET' });
      this.emit(out, { op: 'STORE', name: itTmp });
      this.pushHofIt({ local: itTmp, type: elemType });
      try {
        this.withHofBody(() => {
          this.emit(out, { op: 'LOAD', name: keysTmp });
          this.compileExpr(keyEntry.key!, out, bindings);
          this.emit(out, { op: 'LIST_APPEND' });
        });
      } finally { this.popHofIt(); }
      this.emit(out, { op: 'LOAD', name: idxTmp });
      this.emit(out, { op: 'PUSH_INT', value: 1 });
      this.emit(out, { op: 'ADD' });
      this.emit(out, { op: 'STORE', name: idxTmp });
      this.emit(out, { op: 'JUMP', target: topIdx });
      const exitIdx = out.length;
      (out[jifEndIdx] as { op: 'JUMP_IF_FALSE'; target: number }).target = exitIdx;
      this.emit(out, { op: 'DELETE', name: itTmp });
      this.emit(out, { op: 'DELETE', name: idxTmp });
      this.emit(out, { op: 'DELETE', name: lenTmp });

      this.emit(out, { op: 'LOAD', name: sharedListTmp });
      this.emit(out, { op: 'LOAD', name: keysTmp });
      this.emit(out, { op: 'SORT_LIST', byKey: true, descending: keyEntry.descending });
      this.emit(out, { op: 'DELETE', name: keysTmp });
    }

    this.emit(out, { op: 'LOAD', name: sharedListTmp });
    this.storeIt(lt, out);
    this.emit(out, { op: 'DELETE', name: sharedListTmp });
  }

  private compileMap(
    expr: MapExpression,
    out: Instruction[],
    bindings: Scope,
  ): void {
    if (this.inHofBody) {
      throw new CompileError(
        `cannot nest higher-order list operations`,
      this.currentLoc);
    }
    this.validateHofResultOfSlot(expr.body);
    const lt = this.staticType(expr.list, bindings);
    if (lt && lt.kind !== 'list' && lt.kind !== 'uniqueList') {
      throw new CompileError(
        `'map' requires a list, got ${typeToString(lt)}`,
      this.currentLoc);
    }
    const elemType = this.listElementType(lt);

    // Determine result element type via body's static type with `it` bound.
    this.pushHofIt({ local: '__map_probe__', type: elemType });
    let resultElemType: ChatterType | null;
    try {
      resultElemType = this.withHofBody(() => this.staticType(expr.body, bindings));
    } finally { this.popHofIt(); }

    if (resultElemType === null) {
      throw new CompileError(
        `cannot determine static type of 'map' body; consider using a typed function call or annotating the source list`,
      this.currentLoc);
    }
    const resCode = resultElemType;
    const resTmp = this.freshName('hof_res');

    this.emit(out, { op: 'MAKE_EMPTY_LIST', elementType: resCode });
    this.emit(out, { op: 'STORE', name: resTmp });

    const tmps = this.compileHofLoop(expr.list, elemType, out, bindings, (itLocal) => {
      this.emit(out, { op: 'LOAD', name: resTmp });
      this.compileExpr(expr.body, out, bindings);
      this.emit(out, { op: 'LIST_APPEND' });
    });

    this.emit(out, { op: 'LOAD', name: resTmp });
    this.emit(out, { op: 'DELETE', name: tmps.listTmp });
    this.emit(out, { op: 'DELETE', name: resTmp });
  }

  private compileFilter(
    expr: FilterExpression,
    out: Instruction[],
    bindings: Scope,
  ): void {
    if (this.inHofBody) {
      throw new CompileError(
        `cannot nest higher-order list operations`,
      this.currentLoc);
    }
    this.validateHofResultOfSlot(expr.predicate);
    const lt = this.staticType(expr.list, bindings);
    if (lt && lt.kind !== 'list' && lt.kind !== 'uniqueList') {
      throw new CompileError(
        `'filter' requires a list, got ${typeToString(lt)}`,
      this.currentLoc);
    }
    const elemType = this.listElementType(lt);

    // Static type check: predicate must be boolean (or unknown).
    this.pushHofIt({ local: '__filter_probe__', type: elemType });
    let predType: ChatterType | null;
    try {
      predType = this.withHofBody(() => this.staticType(expr.predicate, bindings));
    } finally { this.popHofIt(); }

    if (predType !== null && !(predType.kind === 'scalar' && predType.name === 'boolean')) {
      throw new CompileError(
        `'filter where' requires a boolean, got ${typeToString(predType)}`,
      this.currentLoc);
    }

    // Result element type is source list element type; if unknown statically,
    // defer to runtime via MAKE_EMPTY_LIST_LIKE on the source list.
    let resCode: ChatterType | null = null;
    if (lt && (lt.kind === 'list' || lt.kind === 'uniqueList')) {
      resCode = lt.element;
    }
    const resTmp = this.freshName('hof_res');
    if (resCode !== null) {
      this.emit(out, { op: 'MAKE_EMPTY_LIST', elementType: resCode });
      this.emit(out, { op: 'STORE', name: resTmp });
    }

    const tmps = this.compileHofLoop(expr.list, elemType, out, bindings, (itLocal) => {
      this.compileExpr(expr.predicate, out, bindings);
      // Runtime guard: predicate must be boolean.
      this.emit(out, { op: 'EXPECT_BOOL_CHECK' });
      const jifSkip = out.length;
      this.emit(out, { op: 'JUMP_IF_FALSE', target: -1 });
      this.emit(out, { op: 'LOAD', name: resTmp });
      this.emit(out, { op: 'LOAD', name: itLocal });
      this.emit(out, { op: 'LIST_APPEND' });
      (out[jifSkip] as { op: 'JUMP_IF_FALSE'; target: number }).target = out.length;
    }, resCode === null ? (listTmp) => {
      this.emit(out, { op: 'LOAD', name: listTmp });
      this.emit(out, { op: 'MAKE_EMPTY_LIST_LIKE' });
      this.emit(out, { op: 'STORE', name: resTmp });
    } : undefined);

    this.emit(out, { op: 'LOAD', name: resTmp });
    this.emit(out, { op: 'DELETE', name: tmps.listTmp });
    this.emit(out, { op: 'DELETE', name: resTmp });
  }

  private compileReduce(
    expr: ReduceExpression,
    out: Instruction[],
    bindings: Scope,
  ): void {
    if (this.inHofBody) {
      throw new CompileError(
        `cannot nest higher-order list operations`,
      this.currentLoc);
    }
    this.validateHofResultOfSlot(expr.start);
    this.validateHofResultOfSlot(expr.body);
    const lt = this.staticType(expr.list, bindings);
    if (lt && lt.kind !== 'list' && lt.kind !== 'uniqueList') {
      throw new CompileError(
        `'reduce' requires a list, got ${typeToString(lt)}`,
      this.currentLoc);
    }
    const elemType = this.listElementType(lt);
    const startType = this.staticType(expr.start, bindings);
    if (startType !== null && startType.kind !== 'scalar' && startType.kind !== 'struct') {
      throw new CompileError(
        `'reduce starting V' requires V to be a number, string, boolean, or struct, got ${typeToString(startType)}`,
      this.currentLoc);
    }
    const accTmp = this.freshName('hof_acc');

    // Static body type check vs start type.
    this.pushHofIt({ local: '__reduce_probe__', type: elemType });
    this.hofAccStack.push({ local: accTmp, type: startType ?? undefined });
    let bodyType: ChatterType | null;
    try {
      bodyType = this.withHofBody(() => this.staticType(expr.body, bindings));
    } finally {
      this.hofAccStack.pop();
      this.popHofIt();
    }
    if (startType !== null && bodyType !== null && !typesEqual(startType, bodyType)) {
      throw new CompileError(
        `'reduce' body type ${typeToString(bodyType)} does not match starting value type ${typeToString(startType)}`,
      this.currentLoc);
    }

    // Initialize accumulator. STORE_VAR locks the type on first store.
    this.compileExpr(expr.start, out, bindings);
    this.emit(out, { op: 'STORE_VAR', name: accTmp });

    // Iterate, evaluating body and re-storing into accumulator (re-checked).
    this.hofAccStack.push({ local: accTmp, type: startType ?? bodyType ?? undefined });
    try {
      const tmps = this.compileHofLoop(expr.list, elemType, out, bindings, (itLocal) => {
        this.compileExpr(expr.body, out, bindings);
        this.emit(out, { op: 'STORE_VAR', name: accTmp });
      });
      this.emit(out, { op: 'LOAD', name: accTmp });
      this.emit(out, { op: 'DELETE', name: tmps.listTmp });
      this.emit(out, { op: 'DELETE', name: accTmp });
    } finally {
      this.hofAccStack.pop();
    }
  }

  private compileDictionaryLiteral(
    expr: DictionaryLiteral,
    out: Instruction[],
    bindings: Scope,
  ): void {
    if (expr.kind === 'empty') {
      const kCode = this.elementAnnotationToCode(expr.keyType!);
      this.rejectInvalidDictKey(kCode);
      const vCode = this.elementAnnotationToCode(expr.valueType!);
      this.emit(out, { op: 'MAKE_EMPTY_DICT', keyType: kCode, valueType: vCode });
      return;
    }
    // Infer key + value types from entries.
    let kInferred: ChatterType | null = null;
    let vInferred: ChatterType | null = null;
    let vHasNone = false;
    for (const e of expr.entries) {
      const kt = this.staticType(e.key, bindings);
      if (kt) {
        const c = kt;
        this.rejectInvalidDictKey(c);
        if (kInferred === null) kInferred = c;
        else if (!typesEqual(kInferred, c)) {
          throw new CompileError(
            `Type mismatch in dictionary literal: mixed key types (${elementHuman(kInferred)} and ${elementHuman(c)})`,
          this.currentLoc);
        }
      }
      const vt = this.staticType(e.value, bindings);
      if (vt === null) {
        if (e.value.type === 'NoneLiteral') vHasNone = true;
      } else {
        vInferred = this.mergeLiteralElementType(vInferred, vt, 'dictionary literal');
      }
    }
    if (kInferred === null || vInferred === null) {
      throw new CompileError(
        `cannot infer dictionary key/value types; use 'empty dictionary from K to V' for empty dictionaries`,
      this.currentLoc);
    }
    // If any value is none, the value type must be optional T
    if (vHasNone && vInferred.kind !== 'optional') {
      vInferred = { kind: 'optional', element: vInferred };
    }
    for (const e of expr.entries) {
      this.compileExprWithExpected(e.key, kInferred, out, bindings);
      this.compileExprWithExpected(e.value, vInferred, out, bindings);
    }
    this.emit(out, {
      op: 'MAKE_DICT',
      count: expr.entries.length,
      keyType: kInferred,
      valueType: vInferred,
    });
  }

  private compileDictGet(
    expr: DictGetExpression,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const dt = this.staticType(expr.dict, bindings);
    if (dt !== null && dt.kind !== 'dict') {
      throw new CompileError(
        `'value of K in X' requires a dictionary, got ${typeToString(dt)}`,
      this.currentLoc);
    }
    if (dt && dt.kind === 'dict') {
      const kt = this.staticType(expr.key, bindings);
      const kc = elementCode(kt);
      if (kc !== null && !typesEqual(kc, dt.keyType)) {
        throw new CompileError(
          `Type mismatch: dictionary key has type ${elementHuman(dt.keyType)}, got ${elementHuman(kc)}`,
        this.currentLoc);
      }
    }
    this.compileExpr(expr.dict, out, bindings);
    this.compileExpr(expr.key, out, bindings);
    this.emit(out, { op: 'DICT_GET' });
  }

  private compileDictSet(
    stmt: DictSetStatement,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const tgt = this.prepareMutationTarget(stmt, bindings, out,
      (l) => `Cannot change value in ${l}: no such binding`);
    const type = tgt.type;
    if (type) {
      if (type.kind !== 'dict') {
        throw new CompileError(
          `Cannot change value in ${tgt.label}: not a dictionary (type ${typeToString(type)})`,
        this.currentLoc);
      }
      const kt = this.staticType(stmt.key, bindings);
      const kc = elementCode(kt);
      if (kc !== null && !typesEqual(kc, type.keyType)) {
        throw new CompileError(
          `Type mismatch: dictionary key has type ${elementHuman(type.keyType)}, got ${elementHuman(kc)}`,
        this.currentLoc);
      }
      const vt = this.staticType(stmt.value, bindings);
      if (!this.canAssignToExpected(type.valueType, vt, stmt.value)) {
        throw new CompileError(
          `Type mismatch: dictionary value has type ${elementHuman(type.valueType)}, got ${vt ? elementHuman(vt) : 'unknown'}`,
        this.currentLoc);
      }
    }
    tgt.load();
    if (type && type.kind === 'dict') this.compileExprWithExpected(stmt.key, type.keyType, out, bindings);
    else this.compileExpr(stmt.key, out, bindings);
    if (type && type.kind === 'dict') this.compileExprWithExpected(stmt.value, type.valueType, out, bindings);
    else this.compileExpr(stmt.value, out, bindings);
    this.emit(out, { op: 'DICT_SET' });
    tgt.cleanup();
  }

  private compileUniqueListLiteral(
    expr: UniqueListLiteral,
    out: Instruction[],
    bindings: Scope,
  ): void {
    if (expr.kind === 'empty') {
      this.emit(out, { op: 'MAKE_EMPTY_UNIQUE_LIST', elementType: this.elementAnnotationToCode(expr.elementType!) });
      return;
    }
    let inferred: ChatterType | null = null;
    let hasUnknownNonNone = false;
    let hasNone = false;
    for (const e of expr.elements) {
      const t = this.staticType(e, bindings);
      if (t === null) {
        if (e.type === 'NoneLiteral') {
          hasNone = true;
        } else {
          hasUnknownNonNone = true;
        }
        continue;
      }
      inferred = this.mergeLiteralElementType(inferred, t, 'unique list literal');
    }
    if (inferred === null) {
      throw new CompileError(`cannot infer unique list element type`, this.currentLoc);
    }
    // If the list contains none, the element type must be optional T
    if (hasNone && inferred.kind !== 'optional') {
      inferred = { kind: 'optional', element: inferred };
    }
    for (const e of expr.elements) {
      this.compileExprWithExpected(e, inferred, out, bindings);
    }
    this.emit(out, {
      op: 'MAKE_UNIQUE_LIST',
      count: expr.elements.length,
      elementType: hasUnknownNonNone ? null : inferred,
    });
  }

  private compileListLiteral(
    expr: ListLiteral,
    out: Instruction[],
    bindings: Scope,
  ): void {
    if (expr.kind === 'empty') {
      this.emit(out, { op: 'MAKE_EMPTY_LIST', elementType: this.elementAnnotationToCode(expr.elementType!) });
      return;
    }
    let inferred: ChatterType | null = null;
    let hasUnknownNonNone = false;
    let hasNone = false;
    for (const e of expr.elements) {
      const t = this.staticType(e, bindings);
      if (t === null) {
        if (e.type === 'NoneLiteral') {
          hasNone = true;
        } else {
          hasUnknownNonNone = true;
        }
        continue;
      }
      inferred = this.mergeLiteralElementType(inferred, t, 'list literal');
    }
    if (inferred === null) {
      throw new CompileError(`cannot infer list element type`, this.currentLoc);
    }
    // If the list contains none, the element type must be optional T
    if (hasNone && inferred.kind !== 'optional') {
      inferred = { kind: 'optional', element: inferred };
    }
    for (const e of expr.elements) {
      this.compileExprWithExpected(e, inferred, out, bindings);
    }
    this.emit(out, {
      op: 'MAKE_LIST',
      count: expr.elements.length,
      elementType: hasUnknownNonNone ? null : inferred,
    });
  }

  private compileBinary(
    expr: BinaryExpression,
    out: Instruction[],
    bindings: Scope,
  ): void {
    if (expr.operator === 'contains') {
      const lt = this.staticType(expr.left, bindings);
      if (lt !== null && lt.kind === 'scalar' && lt.name === 'string') {
        const rt = this.staticType(expr.right, bindings);
        if (rt !== null && !(rt.kind === 'scalar' && rt.name === 'string')) {
          throw new CompileError(
            `Type mismatch: 'contains' on string requires a string on the right, got ${typeToString(rt)}`,
          this.currentLoc);
        }
      } else if (lt !== null && lt.kind === 'scalar' && lt.name !== 'string') {
        throw new CompileError(
          `'contains' requires a list or string on the left, got ${typeToString(lt)}`,
        this.currentLoc);
      } else if (lt !== null && (lt.kind === 'list' || lt.kind === 'uniqueList')) {
        const rt = this.staticType(expr.right, bindings);
        const rc = elementCode(rt);
        if (rc !== null && !typesEqual(rc, lt.element)) {
          throw new CompileError(
            `Type mismatch: 'contains' value type ${elementHuman(rc)} does not match list element type ${elementHuman(lt.element)}`,
          this.currentLoc);
        }
      } else if (lt !== null && lt.kind === 'dict') {
        const rt = this.staticType(expr.right, bindings);
        const rc = elementCode(rt);
        if (rc !== null && !typesEqual(rc, lt.keyType)) {
          throw new CompileError(
            `Type mismatch: 'contains' key type ${elementHuman(rc)} does not match dictionary key type ${elementHuman(lt.keyType)}`,
          this.currentLoc);
        }
      } else if (lt !== null) {
        throw new CompileError(
          `'contains' requires a list, string, or dictionary on the left, got ${typeToString(lt)}`,
        this.currentLoc);
      }
      this.compileExpr(expr.left, out, bindings);
      this.compileExpr(expr.right, out, bindings);
      this.emit(out, { op: 'CONTAINS' });
      return;
    }
    if (expr.operator === 'and' || expr.operator === 'or') {
      this.compileLogicalShortCircuit(expr, out, bindings);
      return;
    }
    if (expr.operator === '==' || expr.operator === '!=') {
      const leftIsNone = expr.left.type === 'NoneLiteral';
      const rightIsNone = expr.right.type === 'NoneLiteral';
      if (leftIsNone || rightIsNone) {
        const subject = leftIsNone ? expr.right : expr.left;
        const subjectType = this.staticType(subject, bindings);
        if (subjectType && subjectType.kind !== 'optional') {
          throw new CompileError(`Type mismatch: cannot compare ${typeToString(subjectType)} and none`, this.currentLoc);
        }
        const explicitNone = this.explicitNoneType(leftIsNone ? expr.left : expr.right);
        if (subjectType && explicitNone && !typesEqual(subjectType, explicitNone)) {
          throw new CompileError(`Type mismatch: cannot compare ${typeToString(subjectType)} and ${typeToString(explicitNone)}`, this.currentLoc);
        }
        this.compileExpr(subject, out, bindings);
        this.emit(out, { op: 'IS_NONE' });
        if (expr.operator === '!=') this.emit(out, { op: 'NOT' });
        return;
      }
    }
    this.compileExpr(expr.left, out, bindings);
    this.compileExpr(expr.right, out, bindings);
    const op = expr.operator;
    // --- Static type checks (skip when either side has unknown static type) ---
    const lt = this.staticType(expr.left, bindings);
    const rt = this.staticType(expr.right, bindings);
    const isArith = (op === '+' || op === '-' || op === '*' || op === '/' || op === '**' || op === 'mod');
    const isCmp = (op === '<' || op === '<=' || op === '>' || op === '>=');
    const isEq = (op === '==' || op === '!=');
    const isLogical = (op === 'and' || op === 'or');
    if (isArith) {
      if (lt && !(lt.kind === 'scalar' && lt.name === 'number')) {
        throw new CompileError(
          `Type mismatch: arithmetic requires numbers, got ${typeToString(lt)}`,
        this.currentLoc);
      }
      if (rt && !(rt.kind === 'scalar' && rt.name === 'number')) {
        throw new CompileError(
          `Type mismatch: arithmetic requires numbers, got ${typeToString(rt)}`,
        this.currentLoc);
      }
    } else if (isCmp) {
      if (lt && !(lt.kind === 'scalar' && lt.name === 'number')) {
        throw new CompileError(
          `Type mismatch: comparison requires numbers, got ${typeToString(lt)}`,
        this.currentLoc);
      }
      if (rt && !(rt.kind === 'scalar' && rt.name === 'number')) {
        throw new CompileError(
          `Type mismatch: comparison requires numbers, got ${typeToString(rt)}`,
        this.currentLoc);
      }
    } else if (isEq) {
      if (lt && rt) {
        const compatible =
          typesEqual(lt, rt) ||
          ((lt.kind === 'list' && rt.kind === 'uniqueList') || (lt.kind === 'uniqueList' && rt.kind === 'list')) && typesEqual(lt.element, rt.element) ||
          (lt.kind === 'optional' && typesEqual(lt.element, rt)) ||
          (rt.kind === 'optional' && typesEqual(rt.element, lt));
        if (!compatible) {
          throw new CompileError(
            `Type mismatch: cannot compare ${typeToString(lt)} and ${typeToString(rt)}`,
          this.currentLoc);
        }
      }
    } else if (isLogical) {
      // Short-circuit path is handled in compileLogicalShortCircuit; this branch
      // is unreachable but kept for the type checker.
      throw new CompileError(`unreachable: logical op '${op}' should be short-circuited`, this.currentLoc);
    }
    switch (op) {
      case '+':  this.emit(out, { op: 'ADD' }); break;
      case '-':  this.emit(out, { op: 'SUB' }); break;
      case '*':  this.emit(out, { op: 'MUL' }); break;
      case '/':  this.emit(out, { op: 'DIV' }); break;
      case '&':  this.emit(out, { op: 'CONCAT' }); break;
      case 'mod': this.emit(out, { op: 'MOD' }); break;
      case '**': this.emit(out, { op: 'POW' }); break;
      case '==': this.emit(out, { op: 'EQ' }); break;
      case '!=': this.emit(out, { op: 'NEQ' }); break;
      case '<':  this.emit(out, { op: 'LT' }); break;
      case '<=': this.emit(out, { op: 'LE' }); break;
      case '>':  this.emit(out, { op: 'GT' }); break;
      case '>=': this.emit(out, { op: 'GE' }); break;
      default:
        throw new CompileError(`Unknown operator: ${op}`, this.currentLoc);
    }
  }

  // Compile `a and b` / `a or b` with short-circuit semantics.
  // Pattern (for 'and'):
  //   <a>
  //   JUMP_BOOL_OP and end   ; if a is false, jump w/ value preserved; else pop and continue
  //   <b>
  //   EXPECT_BOOL_OP and     ; type-check b at runtime when its static type is unknown
  // end:
  // Static type checks on both operands still fire when types are statically known.
  // For 'and', narrowing applies: if LHS is `x is not none`, RHS compiles with x narrowed.
  private compileLogicalShortCircuit(
    expr: BinaryExpression,
    out: Instruction[],
    bindings: Scope,
  ): void {
    const op = expr.operator as 'and' | 'or';
    const lt = this.staticType(expr.left, bindings);
    if (lt && !(lt.kind === 'scalar' && lt.name === 'boolean')) {
      throw new CompileError(
        `Type mismatch: '${op}' requires booleans, got ${typeToString(lt)}`,
        this.currentLoc,
      );
    }
    const rt = this.staticType(expr.right, bindings);
    if (rt && !(rt.kind === 'scalar' && rt.name === 'boolean')) {
      throw new CompileError(
        `Type mismatch: '${op}' requires booleans, got ${typeToString(rt)}`,
        this.currentLoc,
      );
    }
    this.compileExpr(expr.left, out, bindings);
    const jumpIdx = out.length;
    this.emit(out, { op: 'JUMP_BOOL_OP', logicalOp: op, target: -1 });
    
    // For 'and', apply narrowing if LHS is an optional-none-check
    if (op === 'and') {
      const detected = this.detectOptionalNoneCheck(expr.left, bindings);
      if (detected && !detected.isNoneCheck) {
        // LHS is `x is not none` - narrow x to innerType for RHS
        const narrowMap = new Map([[detected.name, detected.innerType]]);
        this.pushNarrowingScope(narrowMap);
        try {
          this.compileExpr(expr.right, out, bindings);
        } finally {
          this.popNarrowingScope();
        }
      } else {
        this.compileExpr(expr.right, out, bindings);
      }
    } else {
      this.compileExpr(expr.right, out, bindings);
    }
    
    this.emit(out, { op: 'EXPECT_BOOL_OP', logicalOp: op });
    (out[jumpIdx] as any).target = out.length;
  }

  // Best-effort static type inference.
  private staticType(expr: Expression, bindings: Scope): ChatterType | null {
    switch (expr.type) {
      case 'NumberLiteral': return { kind: 'scalar', name: 'number' };
      case 'StringLiteral': return { kind: 'scalar', name: 'string' };
      case 'BooleanLiteral': return { kind: 'scalar', name: 'boolean' };
      case 'NoneLiteral': return this.explicitNoneType(expr);
      case 'UnaryExpression':
        return expr.operator === '-'
          ? { kind: 'scalar', name: 'number' }
          : { kind: 'scalar', name: 'boolean' };
      case 'BinaryExpression': {
        const op = expr.operator;
        if (op === '&') {
          return { kind: 'scalar', name: 'string' };
        }
        if (op === '+' || op === '-' || op === '*' || op === '/' || op === '**' || op === 'mod') {
          const lt = this.staticType(expr.left, bindings);
          const rt = this.staticType(expr.right, bindings);
          if ((lt && !(lt.kind === 'scalar' && lt.name === 'number'))
              || (rt && !(rt.kind === 'scalar' && rt.name === 'number'))) {
            return null;
          }
          return { kind: 'scalar', name: 'number' };
        }
        if (op === '<' || op === '<=' || op === '>' || op === '>=') {
          const lt = this.staticType(expr.left, bindings);
          const rt = this.staticType(expr.right, bindings);
          if ((lt && !(lt.kind === 'scalar' && lt.name === 'number'))
              || (rt && !(rt.kind === 'scalar' && rt.name === 'number'))) {
            return null;
          }
        }
        if (op === 'and' || op === 'or') {
          const lt = this.staticType(expr.left, bindings);
          const rt = this.staticType(expr.right, bindings);
          if ((lt && !(lt.kind === 'scalar' && lt.name === 'boolean'))
              || (rt && !(rt.kind === 'scalar' && rt.name === 'boolean'))) {
            return null;
          }
        }
        return { kind: 'scalar', name: 'boolean' };
      }
      case 'IdentifierExpression': {
        const narrowed = this.getNarrowedType(expr.name);
        if (narrowed) return narrowed;
        if (expr.name === 'accumulator' && this.hofAccStack.length > 0) {
          return this.hofAccStack[this.hofAccStack.length - 1].type ?? null;
        }
        const info = bindings.lookup(expr.name);
        if (info) return info.type ?? null;
        if (this.topLevelBindings && bindings !== this.topLevelBindings) {
          const top = this.topLevelBindings.lookup(expr.name);
          if (top) return top.type ?? null;
        }
        return null;
      }
      case 'CallStatement': {
        const genInfo = this.genericFunctions.get(expr.name);
        if (genInfo !== undefined) {
          return this.staticTypeForGenericCall(expr, genInfo, bindings);
        }
        const rt = this.functionReturnTypes.get(expr.name);
        return rt ?? null;
      }
      case 'EmptyAliasLiteral': {
        return this.resolveEmptyAlias((expr as any).name, (expr as any).loc);
      }
      case 'ListLiteral': {
        if (expr.kind === 'empty') {
          const code = this.elementAnnotationToCode(expr.elementType!);
          return { kind: 'list', element: code };
        }
        let inferred: ChatterType | null = null;
        for (const e of expr.elements) {
          const t = this.staticType(e, bindings);
          const c = t;
          if (c !== null) { inferred = c; break; }
        }
        return inferred !== null ? { kind: 'list', element: inferred } : null;
      }
      case 'UniqueListLiteral': {
        if (expr.kind === 'empty') {
          const code = this.elementAnnotationToCode(expr.elementType!);
          return { kind: 'uniqueList', element: code };
        }
        let inferred: ChatterType | null = null;
        for (const e of expr.elements) {
          const t = this.staticType(e, bindings);
          const c = t;
          if (c !== null) { inferred = c; break; }
        }
        return inferred !== null ? { kind: 'uniqueList', element: inferred } : null;
      }
      case 'DictionaryLiteral': {
        if (expr.kind === 'empty') {
          const k = this.elementAnnotationToCode(expr.keyType!);
          const v = this.elementAnnotationToCode(expr.valueType!);
          return { kind: 'dict', keyType: k, valueType: v };
        }
        let kInf: ChatterType | null = null;
        let vInf: ChatterType | null = null;
        for (const e of expr.entries) {
          if (kInf === null) {
            const c = elementCode(this.staticType(e.key, bindings));
            if (c !== null) {
              if (c.kind === 'mutableStruct') return null;
              kInf = c;
            }
          }
          if (vInf === null) {
            const c = elementCode(this.staticType(e.value, bindings));
            if (c !== null) vInf = c;
          }
          if (kInf !== null && vInf !== null) break;
        }
        if (kInf !== null && vInf !== null) {
          return { kind: 'dict', keyType: kInf, valueType: vInf };
        }
        return null;
      }
      case 'DictGetExpression': {
        const dt = this.staticType(expr.dict, bindings);
        if (dt && dt.kind === 'dict') {
          return dt.valueType;
        }
        return null;
      }
      case 'ItemAccessExpression':
      case 'LastItemExpression': {
        const tt = this.staticType((expr as any).target, bindings);
        if (tt && (tt.kind === 'list' || tt.kind === 'uniqueList')) {
          return tt.element;
        }
        return null;
      }
      case 'LengthExpression': {
        const tt = this.staticType(expr.target, bindings);
        if (tt && (tt.kind === 'struct' || tt.kind === 'mutableStruct')) {
          const info = this.structInfoForType(tt);
          const f = info?.fields.find(d => d.name === 'length');
          if (f) return f.type;
        }
        return { kind: 'scalar', name: 'number' };
      }
      case 'EndIndexSentinel':
        return { kind: 'scalar', name: 'number' };
      case 'CharacterAccessExpression':
      case 'LastCharacterExpression':
      case 'SubstringExpression':
        return { kind: 'scalar', name: 'string' };
      case 'ListSliceExpression': {
        const tt = this.staticType(expr.target, bindings);
        if (tt && tt.kind === 'list') {
          return { kind: 'list', element: tt.element };
        }
        return null;
      }
      case 'ReadFileLinesExpression':
        return { kind: 'list', element: { kind: 'scalar', name: 'string' } };
      case 'CodeOfExpression':
        return { kind: 'scalar', name: 'number' };
      case 'CharacterFromCodeExpression':
        return { kind: 'scalar', name: 'string' };
      case 'IsCharClassExpression':
        return { kind: 'scalar', name: 'boolean' };
      case 'IsEmptyExpression':
        return { kind: 'scalar', name: 'boolean' };
      case 'MakeStructExpression': {
        const info = this.structs.get(expr.structName);
        if (!info) return null;
        try {
          const concreteInfo = this.resolveMakeStruct(expr, info, bindings);
          if ((info.typeVars ?? []).length > 0) {
            return { kind: info.mutable ? 'mutableStruct' : 'struct', mangled: concreteInfo.mangled, genericBase: info.mangled, typeArgs: concreteInfo.typeArgs ?? [] };
          }
          return { kind: info.mutable ? 'mutableStruct' : 'struct', mangled: concreteInfo.mangled };
        } catch {
          return null;
        }
      }
      case 'FieldAccessExpression': {
        const tt = this.staticType(expr.target, bindings);
        if (tt && tt.kind === 'dict') {
          if (expr.fieldName === 'keys') {
            return { kind: 'uniqueList', element: tt.keyType };
          }
          if (expr.fieldName === 'values') {
            return { kind: 'list', element: tt.valueType };
          }
          return null;
        }
        if (tt && (tt.kind === 'struct' || tt.kind === 'mutableStruct')) {
          const info = this.structInfoForType(tt)
          const f = info?.fields.find(d => d.name === expr.fieldName);
          return f?.type ?? null;
        }
        return null;
      }
      case 'StructWithExpression':
        return this.staticType(expr.target, bindings);
      case 'MapExpression': {
        const lt = this.staticType(expr.list, bindings);
        if (!lt || (lt.kind !== 'list' && lt.kind !== 'uniqueList')) return null;
        const et = this.listElementType(lt);
        this.pushHofIt({ local: '__sttype__', type: et });
        try {
          const bt = this.staticType(expr.body, bindings);
          if (!bt) return null;
          return { kind: 'list', element: bt };
        } finally { this.popHofIt(); }
      }
      case 'FilterExpression': {
        const lt = this.staticType(expr.list, bindings);
        if (!lt || (lt.kind !== 'list' && lt.kind !== 'uniqueList')) return null;
        return { kind: 'list', element: lt.element };
      }
      case 'ReduceExpression':
        return this.staticType(expr.start, bindings);
      case 'ItExpression': {
        const narrowed = this.getNarrowedType('__it__');
        if (narrowed) return narrowed;
        if (this.hofItStack.length > 0) {
          return this.hofItStack[this.hofItStack.length - 1].type ?? null;
        }
        return this.currentItType;
      }
      default:
        return null;
    }
  }
}

// --- Path-termination analyzer (pure helpers) ---

export function statementTerminates(stmt: Statement): boolean {
  if (stmt.type === 'ReturnStatement') return true;
  if (stmt.type === 'FailStatement') return true;
  if (stmt.type === 'IfStatement') {
    if (stmt.elseBody === null) return false;
    for (const b of stmt.branches) {
      if (!blockTerminates(b.body)) return false;
    }
    if (!blockTerminates(stmt.elseBody)) return false;
    return true;
  }
  // `repeat forever` never falls through unless an `exit repeat` breaks out
  // of this particular loop.
  if (stmt.type === 'RepeatStatement' && stmt.kind === 'forever') {
    return !containsExitForEnclosingLoop(stmt.body);
  }
  return false;
}

/**
 * True if `stmts` contains an `exit repeat` that targets the loop whose body
 * this is. `if` / `else` arms are searched; nested `repeat` bodies are not,
 * because an `exit repeat` there only leaves the inner loop.
 */
function containsExitForEnclosingLoop(stmts: Statement[]): boolean {
  for (const s of stmts) {
    if (s.type === 'ExitRepeatStatement') return true;
    if (s.type === 'IfStatement') {
      for (const b of s.branches) {
        if (containsExitForEnclosingLoop(b.body)) return true;
      }
      if (s.elseBody && containsExitForEnclosingLoop(s.elseBody)) return true;
    }
  }
  return false;
}

/**
 * Like blockTerminates, but also counts `exit repeat` / `next repeat` as
 * leaving: control never falls out of the block into the code after it.
 * Used for flow narrowing only (not for missing-return analysis, where
 * falling out of the loop still matters).
 */
function statementLeavesFlow(stmt: Statement): boolean {
  if (statementTerminates(stmt)) return true;
  if (stmt.type === 'ExitRepeatStatement' || stmt.type === 'NextRepeatStatement') return true;
  if (stmt.type === 'IfStatement' && stmt.elseBody !== null) {
    return stmt.branches.every(b => blockLeavesFlow(b.body)) && blockLeavesFlow(stmt.elseBody);
  }
  return false;
}

function blockLeavesFlow(stmts: Statement[]): boolean {
  return stmts.some(statementLeavesFlow);
}

export function blockTerminates(stmts: Statement[]): boolean {
  for (const s of stmts) {
    if (statementTerminates(s)) return true;
  }
  return false;
}

export function compile(program: Program): BytecodeProgram {
  return new Compiler().compile(program);
}
