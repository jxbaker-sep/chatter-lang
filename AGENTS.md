# Chatter Language — Project Memory

## Project
Path: `/Users/jxbaker/dev/chatter`
Stack: TypeScript, Jest, Node. Scripts: `npm test`, `npm run build`, `npm run dev`.
CLI: `npx ts-node src/index.ts [--no-warn] <file.chatter> [args...]` runs the full pipeline. Options go before the file path; everything after it is passed to the script. `--no-warn` silences compiler warnings (errors still print); unknown `--` options → usage error.

## Architecture (two-phase)
1. **Compiler**: lex → parse → emit bytecode
2. **VM**: stack-based interpreter

### Files
- `src/lexer.ts` — INDENT/DEDENT Python-style, skips `#` comments
- `src/ast.ts` — node types
- `src/parser.ts` — recursive descent
- `src/bytecode.ts` — Instruction union + BytecodeProgram
- `src/compiler.ts` — two-pass: collect signatures + outer bindings, then emit
- `src/vm.ts` — stack VM with per-frame `it`
- `src/cli.ts` — wires pipeline + runs
- `src/index.ts` — entry point
- `tests/` — jest tests (unit + golden)
- `tests/chatter/*.chatter` + `.expected` — golden integration tests
- `tests/golden.test.ts` — auto-discovers and runs all golden cases
- `examples/hello_world.chatter` — user-authored example

## Test status
1381 tests passing.

## Language spec (current)

### Syntax
- Line-oriented, verb-first statements.
- `#` comments (whole line or trailing).
- Python-style indentation for blocks (`function ... end`, `if ... end`).

### Types
- `number` = signed integer, safe range ±(2^53 − 1) = ±9_007_199_254_740_991. Overflow = runtime error. Number literals may use `_` as a digit separator (e.g. `10_000`, `1_000_000`); `_` is allowed only between digits, no doubles, no leading/trailing.
- `string` = double-quoted literals.
- `boolean` = `true` / `false`. Prints as literal `true`/`false`.
- `list of TYPE` — mutable, ordered, **reference-value** list of elements of any one type. Assignment / argument passing / returning aliases the same underlying list (mutations visible via every reference).
- Nested lists (`list of list of T`) are supported; parenthesize nested literals: `list of (list of 1), (list of 2)`.

### Statements
- `say expr (, expr)*` — prints one or more expressions space-separated on one line, terminated by newline. **Does NOT update `it`** (for debugging). Empty `say` or trailing comma = compile error. Single-arg form output is byte-identical to the old single-expression `say`. List literals stay greedy in `say` arg position — use parens to mix a list alongside other items: `say (list of 1, 2), "end"`.
- `constant NAME is expr` — immutable binding. Duplicate `constant` = compile error.
- `variable NAME is expr` — **mutable** binding. Initializer required. Type-locked at first assignment to whichever of {number, string, boolean} the value is. Same scoping rules as `constant` (block-scoped; cannot shadow a binding visible from an enclosing scope; no redeclaration at same level — including mixing `constant`/`variable`). Sibling blocks (e.g. the `if` and `else` arms of an `if`/`else`) may each declare their own `foo` independently. Does NOT update `it`.
- `change NAME to expr` — reassigns an existing `variable`. Compile error if NAME is not a `variable` (e.g. a `constant`, param, loop var, or undeclared). Runtime error if the new value's type doesn't match the locked type (message mentions name + expected/got). Does NOT update `it`.
- Arithmetic sugar — read-modify-write at any of three lvalue forms:
  - `add EXPR to TARGET`
  - `subtract EXPR from TARGET`
  - `multiply TARGET by EXPR`
  - `divide TARGET by EXPR`

  Where TARGET is one of:
  - **bare `NAME`** — must be a `variable` of locked type `number` (compile error if statically known to be string/boolean; deferred runtime check otherwise).
  - **`item INDEX of NAME`** — `NAME` must be a list whose element type is `number`. The `end` index sentinel is supported. Compile error on unique-list target (no random access). Equivalent to `change item INDEX of NAME to (item INDEX of NAME) <op> EXPR` — but `NAME` and `INDEX` are each evaluated **once** (compiler emits temps).
  - **`value of KEY in NAME`** — `NAME` must be a dictionary whose value type is `number`. Equivalent to `change value of KEY in NAME to (value of KEY in NAME) <op> EXPR` — `NAME` and `KEY` evaluated once. Runtime error if the key is missing (read-modify-write does not auto-insert in v1).

  None of de four forms update `it`. The `add EXPR to NAME` form remains overloaded for unique-list targets (silent insert via UNIQUE_LIST_ADD); the listItem / dictValue forms only do arithmetic.
- `function NAME [takes TYPE IDENT (LABEL TYPE IDENT)*] [returns TYPE] is ... end function` — function decl. `TYPE` is `number`, `boolean`, or `string`. Zero-arg functions omit `takes` entirely. First param is positional (no label). Each subsequent param is preceded by a **separator label** that is used at the call site; the param's **body name** (the IDENT) is what the body code refers to. `LABEL` may be any IDENT or any non-stop KEYWORD (e.g. `to`, `with`, `from`, `in` are valid labels; `is`, `end`, `if`, `and`, `takes`, `returns`, ... are not). Duplicate body names in the same function → compile error. Duplicate labels are allowed; at the call site, multiple args with the same label bind to the matching params **in declaration order**. The closing `end function` qualifier is **required** (bare `end` is a parse error).

  **Two kinds of function (determined by presence of `returns` clause):**
  - **Void** (no `returns`): body may use bare `return` (no expression) to exit early. `return EXPR` in a void function is a **compile error**. Call sites emit `DROP` after `CALL` — the call does **NOT** update `it`. A void function used in expression position (`constant x is greet`, `say greet`, `greet + 1`, etc.) is a **compile error**. Empty void body is legal.
  - **Typed** (`returns TYPE`): every execution path must end with an explicit `return EXPR` (compile-time path analysis; see below). `return` alone is a compile error. `return EXPR`: if EXPR's static type mismatches the declared type → compile error; if unknown → runtime `CHECK_TYPE` op is emitted. Call sites emit `STORE_IT` normally. Empty typed body or fall-through → compile error ("missing return").

  **Path-termination analyzer** (`statementTerminates` / `blockTerminates` in `compiler.ts`):
  - `return` terminates.
  - `fail` terminates.
  - `if` with else terminates iff every branch (all `else if` + `else`) terminates; missing else never terminates.
  - `repeat forever` terminates iff its body contains no `exit repeat` targeting it (searched through `if` / `else if` / `else` arms, but not into nested `repeat` bodies, whose `exit repeat` only leaves the inner loop). So a typed function may end in a `repeat forever` whose only ways out are `return` / `fail`.
  - All other `repeat` forms never contribute termination (loop body may run zero times).
  - All other statements: not terminating.
- `return expr` / `return` — `return expr` in typed fns, bare `return` in void fns only. Multiple returns allowed.
- **`the result of CALL` sugar** — appears ONLY at the top of the RHS of these four host statements (not as an expression, never nested, never inside an arg position):
  - `constant NAME is the result of CALL` ≡ `CALL` (typed-call, updates `it`) followed by `constant NAME is it`.
  - `variable NAME is the result of CALL` ≡ same, then `variable NAME is it`. Type-locks NAME to CALL's declared return type.
  - `change NAME to the result of CALL` ≡ same, then `change NAME to it`. Compile error if NAME's locked type statically mismatches CALL's return type.
  - `return the result of CALL` ≡ same, then `return it`. CALL's return type must match the enclosing function's declared return type.
  CALL parses exactly like a normal call statement (function name, optional positional first arg, zero or more named args, terminated by newline). The function MUST be a known user-defined or imported function (primitives like `length` / `character` / `code` are not callable; missing IDENT after `of` produces a parse error). The function MUST be typed (have a `returns` clause) — calling a void function is a compile error: `'the result of' requires a typed function, but 'X' is void`. After the sugared line, `it` equals the call's return value (the host statement does NOT independently update `it`). The leading `the` is **optional** (`constant x is result of f arg` works the same as `constant x is the result of f arg`). `the` and `result` are NOT reserved keywords — detection is a contextual peek for `[the] result of` immediately after `to` / `is` / `return`. Implemented via an optional `precall: CallStatement | null` field on `ConstantDeclaration`, `VarDeclaration`, `ChangeStatement`, and `ReturnStatement`; when set, the compiler emits the call (+`STORE_IT`) before the host store/return.

- **Optional cosmetic `the` in front of any noun-phrase form.** Anywhere an expression of the shape `<word> ... of EXPR` appears (`length of`, `item N of`, `last item of`, `last character of`, `character N of`, `characters A to B of`, `lines of file`, `code of`, struct field access `FIELD of EXPR`), the parser accepts an optional leading `the` and silently drops it. So `the length of xs`, `the item 2 of xs`, `the X of point`, `the code of "A"`, etc. all parse identically to the bare form. `the` remains a contextual identifier (not a reserved keyword): `variable the is 99 / say the` still works. Inside an index slot (the EXPR in `item N of`, `character N of`, `characters A to B of`), the `the FIELD of EXPR` form is suppressed for the same reason field-access parsing is — to avoid stealing the `of`. The same optional `the` is accepted at the start of **statement targets**: `change the FIELD of X to V`, `change the item N of L to V`, `change the value of K in D to V`, the arithmetic-sugar slots (`add 1 to the FIELD of X`, `multiply the item 2 of L by 3`, …), and `remove the item N from L`. It's only dropped when followed by `item …` or `WORD of …`, so `change the to 5` on a variable named `the` still works.
- **Optional cosmetic `an` in front of any empty literal.** `an empty list of T`, `an empty unique list of T`, `an empty dictionary from K to V`, `an empty optional T`, and `an empty ALIAS` parse identically to the bare `empty …` forms (e.g. `variable names is an empty list of string`). `an` is a contextual identifier, not reserved — it is dropped only when immediately followed by `empty` (handled at the top of `parsePrimary`), so `constant an is 3 / say an` still works. Since the literal is an ordinary expression, `x is an empty list of T` / `expect o to be an empty optional number` are **equality comparisons** against the literal. `an` never introduces the emptiness predicate: `x is an empty` / `expect x to be an empty` → parse error `'an empty' must be followed by a type, e.g. 'an empty list of number'` (use `x is empty`). A bare `empty` with no type in expression position reports the parallel `'empty' must be followed by a type` error.
- `NAME firstArg LABEL1 val1 LABEL2 val2` — function call: first arg positional, rest selected by the declared separator labels. Calling a name that isn't a local function, an imported function, or a generic function is a **compile error** — `Undefined function: 'X' (is it missing from a 'use ... from' import?)` — even if the call is never reached at runtime. (It used to be a runtime error raised when the call executed.)
- `if cond ... [else if cond ... ]* [else ...] end if` — the closing `end if` qualifier is **required** (bare `end` is a parse error).
- `repeat N times ... end [repeat]` — run body N times. N must be a number; N=0 = 0 iterations; N<0 = runtime error.
- `repeat forever ... end repeat` — unconditional loop; leave it with `exit repeat`, `return`, or `fail`. `next repeat` jumps back to the top. `forever` is a contextual keyword (not reserved). See the path-termination analyzer for how it interacts with missing-return checks.
- `repeat with i from A down to B ... end repeat` — inclusive descending range loop (`i` = A, A−1, …, B). If A < B, zero iterations. `by STEP` is **not** supported with `down to` in v1 (compile error `does not support 'by' in v1`). Same scoping rules as the ascending form. `down` is a contextual keyword (not reserved).
- `repeat with i from A to B ... end [repeat]` — inclusive range loop. `i` is block-scoped (mutable across iterations, invisible after loop). `i` cannot shadow outer bindings (compile error). `constant i is ...` inside body also a compile error (duplicate binding). If A > B, zero iterations.
- `repeat while cond ... end [repeat]` — pre-test while loop. `cond` must be a boolean (runtime error otherwise). Note: without mutable state, rarely useful for now.
- All three variants require `end repeat` as the closer (bare `end` is a parse error).
- `exit repeat` — immediately terminates the innermost enclosing `repeat` loop, transferring control to the statement immediately after `end repeat`. Compile error if used outside any `repeat` (including inside an `if` that is not inside a repeat, and inside a function body outside a loop). Valid inside `if` / `else` blocks nested inside a repeat. Always targets the innermost repeat. Works in all four loop forms.
- `next repeat` — skips to the next iteration of the innermost enclosing `repeat` loop. For `N times` / `with i from A to B` / `with x in LIST`: runs the loop's increment (counter / `i` by step / index) then re-checks the bound. For `while COND`: jumps straight back to re-evaluate the condition. Same scope rules as `exit repeat`. Bare `exit` / `next` without `repeat` is a parse error.
- `expect PREDICATE (, EXPR)*` — assertion statement.
  - `PREDICATE` forms:
    - Any boolean expression: `expect c is a digit`, `expect n is greater than 0 and n is less than 10` (via existing ops), `expect xs contains 5`, etc.
    - `to be` sugar (standalone statement only — not an expression), equivalent to the matching `is`-form:
      - `expect X to be Y` ≡ `expect X is Y`
      - `expect X to not be Y` ≡ `expect X is not Y`
      - `expect X to be less than Y` / `to be greater than Y` / `to be at least Y` / `to be at most Y`
      - `expect X to be a digit` / `to be a letter` / `to be whitespace`
      - `expect X to be empty` / `to not be empty` (polymorphic over strings and lists)
      - `expect X to contain Y` ≡ `expect X contains Y`; `expect X to not contain Y` ≡ `expect X does not contain Y` (polymorphic over strings, lists, unique lists, dictionaries)
      - `be` and `contain` are NOT reserved keywords; parsed contextually after `to` (or `to not`). `to` is already reserved.
  - Predicate must evaluate to boolean at runtime (`expect requires a boolean, got X` otherwise).
  - On failure without a message: throws `expect failed: <source-echo>` where `<source-echo>` is the original source text of the predicate (including the `to be` wording if that form was used).
  - **Optional variadic message clause** `, EXPR (, EXPR)*` (parallel to `say`):
    - Zero or more comma-separated message items. Works with every predicate form, including the `to be` sugar (`expect x to be 5, "x was", x`).
    - Items may be **any type** (number, boolean, list, struct, dict, optional, ...). Each is formatted exactly as `say` formats it and items are joined with single spaces — byte-identical to `say item1, item2, ...` minus the newline. (No string requirement.)
    - Trailing comma after the last item → parse error (`Expected expression after ',' in expect statement`). List literals are greedy in item position — parenthesize to mix a list with other items: `expect ok, (list of 1, 2), "end"`.
    - **Lazy evaluation**: items are evaluated ONLY when the predicate fails, left to right. On success none run (so `expect true, character 100 of "hi"` never raises).
    - On failure with ≥1 item, the error is `expect failed: <joined items>` — the joined text REPLACES the source-echo. With zero items: `expect failed: <source-echo>` (unchanged).
  - Narrowing via `expect x is not none` works with or without message items.
  - `expect` does NOT update `it`.
- `fail EXPR (, EXPR)*` — unconditionally raises a runtime error. One or more comma-separated items of any type, evaluated left to right, formatted exactly as `say` formats them and joined with single spaces; the error is `fail: <joined>` (so `fail "oops"` → `fail: oops`). Bare `fail` → parse error (`fail requires a message expression`); trailing comma → parse error. List literals are greedy in item position like `say` — use parens to mix a list with other items. Does NOT update `it`. Counts as a **terminating** statement for missing-return path analysis (e.g. a typed function's `else` arm may end in `fail` instead of `return`).

### Expressions
- Arithmetic: `+ - * / ** mod`. Standard precedence: `**` > `*/ mod` > `+-`. `mod` is a keyword, same precedence as `*` and `/`, left-associative. **Floored-division modulo** (sign follows divisor, à la Python/Ruby). Result of `a mod b` (when `b > 0`) is always in `[0, b)`. Runtime error on `mod 0`.
- Equality: `is`, `is not` — value + type comparison. Lists and dictionaries compare structurally. Type mismatch = compile error when both types are statically known, else runtime error. Lower precedence than arithmetic, higher than logical. (`==` and `!=` are **not** tokens; they cause a tokenisation error.)
- Comparison (numbers only, same precedence as `is`/`is not`):
  - `a is less than b` → `<`
  - `a is at most b` → `<=` (also spelled `a is less than or equal to b`)
  - `a is greater than b` → `>`
  - `a is at least b` → `>=` (also spelled `a is greater than or equal to b`)
  - Non-number operands → RuntimeError ("Type mismatch: comparison requires numbers"). Positive forms only (no `is not less than` etc. yet).
  - Reserved keywords: `less`, `greater`, `at`. (`than`, `least`, `most`, `equal` are contextual, not reserved.)
- Logical: `not` (unary, strict — operand must be boolean), `and`, `or` (binary, **short-circuit**: RHS is evaluated only when needed). Precedence: `is`/`is not` > `not` > `and`/`or`.
- Unary `-` on numbers: `-EXPR` is legal anywhere a primary is (literals, vars, expressions). Binds tighter than `**`, so `-2 ** 2 = 4` (i.e. `(-2) ** 2`). Operand must be `number` or compile error.
- **Hybrid paren rule** for `and`/`or`: same-operator chains fine; mixing `and` with `or` at same level = compile error ("parentheses required"). `(a and b) or c` is OK. Parens reset context.
- `it` — meta-syntactic var holding last statement's result. **Per-frame/function-scoped**. `say` does not touch it.
- Parenthesised expressions allowed everywhere.

### Mutation targets
Every statement that mutates a collection or mutable struct in place accepts an arbitrary **primary expression** as its target, not just a bare name. This covers:
- `change item N of TARGET to V`, `change FIELD of TARGET to V`, `change value of K in TARGET to V`
- `append V to TARGET`, `prepend V to TARGET`, `insert V at N in TARGET`, `remove item N from TARGET`, `remove V from TARGET`
- arithmetic sugar on a slot: `add/subtract/multiply/divide` with `item N of TARGET`, `value of K in TARGET`, `FIELD of TARGET`
- `add V to SLOT` (unique-list insert) where SLOT is `item N of TARGET` / `value of K in TARGET` / `FIELD of TARGET`

Examples: `change item 2 of item 1 of grid to "#"`, `append 7 to item 2 of grid`, `add 1 to n of item 2 of counters`, `append 2 to xs of bag`, `add "b" to tags of bag`.

Rules:
- TARGET is evaluated **exactly once**, before the index/key/value expressions (compiler emits a `_rep_*_mut_target_N` temp). Since lists, unique lists, dictionaries, and mutable structs are references, mutating the evaluated value mutates the original in place. No VM changes.
- Bare-name rebinding (`change NAME to V`, `add V to NAME` on a number variable) stays name-only.
- **Immutable structs are immutable only at their own level**: `change x of item 1 of points to 5` on an immutable struct is still a compile error, but a collection stored in an immutable struct's field may be mutated through it (`append 1 to xs of p`) — consistent with aliasing (`constant l is xs of p` / `append 1 to l`).
- **`add` disambiguation**: `add V to SLOT` is arithmetic when SLOT's static type is `number`, a unique-list insert when it's a `unique list`, and a compile error (`'add' cannot insert into a list`) when it's a `list`. If SLOT's type can't be determined at compile time (e.g. its container's type is unknown) → compile error `cannot tell whether 'add' is arithmetic or a unique-list insert: the type of 'X' is not known at compile time`. This also applies when the container is a bare name of unknown type (previously deferred to runtime arithmetic).
- `end` in index slots binds to the nearest index slot's target: in `change item end of item end of grid to v`, the outer `end` is the inner row's length and the inner `end` is `grid`'s length.
- Error messages quote the target's source text (`Cannot append to 'item 1 of xs': not a list (type number)`).
- Flow-narrowed optional names now work as mutation targets for every statement (previously only field mutation honoured narrowing).
- AST: target-bearing statements extend `MutationTarget { target: Expression; targetText: string }` (replacing the old `listName` / `dictName` / `targetName` string fields). Compiler helper: `prepareMutationTarget`.

### Scoping
- `constant` bindings are immutable; `variable` bindings are mutable but type-locked.
- **Lexical block scoping.** Each `if` / `else if` / `else` arm and each `repeat` body introduces its own scope, parented to the enclosing block. A name lookup walks the scope chain. A function body sees only: its own params/locals (block-scoped), and **module top-level** `constant`/`variable` bindings. It does NOT see locals of any caller frame. A reference to an unknown name is a compile error (`Undefined variable: 'X'`). Bare-NAME `change NAME to V` and bare-NAME arithmetic sugar on a number variable (`add EXPR to NAME`, `subtract EXPR from NAME`, `multiply NAME by EXPR`, `divide NAME by EXPR`) can only target `variable`s declared in de **same** function body's scope chain — not module-top-level variables. Collection mutations (`change item N of L to V`, `append/prepend/insert at/remove item from L`, `change value of K in D to V`, `remove K from D`, `add EXPR to UNIQUE_LIST`, `remove EXPR from UNIQUE_LIST`, and arithmetic sugar targeting `item N of L` or `value of K in D`) DO work on any visible binding, including module top-level — dey mutate de underlying aggregate through its reference rather than rebinding a name.
- A `constant` / `variable` declaration **cannot shadow** any binding visible from an enclosing scope (compile error). Sibling scopes (e.g. `if`/`else` arms) may each declare the same name independently — they are not enclosing each other.
- Redeclaring a name already bound at the **same** scope level → compile error (including mixing `constant`/`variable`).
- Param names **cannot shadow** outer bindings — compile error. Block-declared locals also cannot shadow params.
- **Internal**: each block-declared name is mangled to a unique internal form (`foo`, `foo$1`, `foo$2`, …) tracked per-function via a shared mangled-name set. The VM is unaware of scopes — it sees flat distinct local names. Loop variables do NOT need a `DELETE` op (mangling makes them unique to their iteration scope); internal repeat temps still emit `DELETE`.

### Keywords reserved for mutable vars
`variable`, `change`, `add`, `subtract`, `multiply`, `divide`, `by`

Note: `by` is reserved (it has special meaning in `multiply X by Y`, `divide X by Y`, `sort NAME by KEY`, and `repeat with i from A to B by STEP`) but is **not** a stop keyword — it may be used as a function parameter / call-site separator label (e.g. `function multiply_complex takes ComplexNumber lhs by ComplexNumber rhs ...`). The four constructs above each begin with their own reserved keyword (`multiply` / `divide` / `sort` / `repeat`), so dere is no parse-time ambiguity.

### Loop-control words (contextual)
`exit`, `next`, `forever`, `down`, `times` are **not** reserved — see "Contextual (non-reserved) keywords" below. `exit repeat` / `next repeat` work as before; a bare `exit` / `next` parses as a call and, absent a function of that name, reports `Undefined function: 'exit' … — did you mean 'exit repeat'? (expected 'repeat' after 'exit')`.

### Keywords reserved for lists
`list`, `of`, `empty`, `item`, `items`, `contains`, `append`, `prepend`, `insert`, `in`, `remove`. (`unique`, `last`, `length` are contextual.)

### Keywords reserved for string operations
`character`, `characters`. `contains`, `of` are shared with lists.

### File I/O words (contextual)
`read`, `file`, `lines` are **not** reserved. See "File I/O" below and "Contextual (non-reserved) keywords".

### Keywords reserved for modules
`use`, `from`, `export`. See "Modules (v1)" below. (`from` is also reused by the `subtract X from Y` form and the `dictionary from K to V` type spelling.)

### Keywords reserved for dictionaries
`dictionary`. The supporting words `value`, `keys`, `values` are **not** reserved — they remain valid identifiers and struct field names; the parser disambiguates contextually (see "Dictionaries (v1)" below).

### Keywords reserved for higher-order list ops
`sort`, `map`, `filter`, `reduce`, `using`, `where`, `starting`, `ascending`, `descending`, `accumulator`. See "Higher-order list operations (v1)" below.

### Type-alias / optional / mutable words
`none` is reserved. `type`, `optional`, `mutable`, `over` are contextual (see below). See "Type aliases (v1)", "Optionals (v1)" and "Mutable structs (v1)".

### Contextual (non-reserved) keywords
These words lex as ordinary `IDENT` tokens, so they may be used as variable / constant / parameter / function / loop-variable / struct-field names and as call or parameter separator labels. The parser gives them their keyword meaning only when the surrounding shape matches (keyword meaning wins whenever it does). Helpers in `src/parser.ts`: `isWord(tok, w)` / `consumeWord(w)`.
- `times` — after the count expression in `repeat EXPR times` (`repeat times times` works).
- `forever` — `repeat forever` immediately followed by end of line; otherwise `repeat forever times` is a counted loop over a binding named `forever`.
- `down` — `repeat with i from A down to B` (`down` followed by `to`).
- `than` — after `less` / `greater`; `equal` — in `or equal to` after those; `least` / `most` — after `at`.
- `over` — after the name in `function NAME over T …` / `[mutable] struct NAME over T …`.
- `file` — in `read file EXPR` and `lines of file EXPR`.
- `lines` — `lines of file EXPR` when the token after `file` can start an expression; otherwise `lines of X` is ordinary field access (`lines of file` with a binding named `file`).
- `length` — `length` followed by `of` is always the length expression (including in index slots and after `the`; struct `length`-field lowering unchanged). Bare `length` is an identifier.
- `last` — followed by `item` / `character` → `last item of` / `last character of`; otherwise identifier (and `last of X` is field access).
- `unique` — followed by `list` → unique-list type / literal / `empty unique list of T`.
- `optional` — in type positions always the optional type constructor; also `empty optional T` and `is empty optional T`. Declaring a struct or type alias named `optional` → parse error `cannot name a struct 'optional' — 'optional' is the optional type constructor`.
- `mutable` — at statement start (or after `export`) followed by `struct` → mutable struct decl. In type positions, `mutable NAME` still reports `redundant 'mutable' at type reference`.
- `type` — at statement start, `type IDENT is …` (or `export type …`) → type alias (inside a function body still errors `'type' alias declarations may only appear at module top level`). Otherwise a call to a function named `type`.
- `read` — at statement start followed by `file` + an expression → `read file EXPR`; otherwise a call.
- `next` / `exit` — at statement start followed by `repeat` → `next repeat` / `exit repeat`; otherwise a call.
Other pre-existing contextual words: `the`, `an`, `a`, `code`, `value`, `keys`, `values`, `be`, `contain`, `does`, `digit`, `letter`, `whitespace`, `result`, `then`, `format`.
Golden tests: `tests/chatter/contextual_keywords/`. The VS Code TextMate grammar still highlights these words as keywords regardless of use.

### Modules (v1)
One file = one module. The file path (normalized absolute) identifies the module; the entry file passed to the `chatter` CLI is module #1 and may `use` and/or `export` just like any other module.

**Import**: `use NAME (, NAME)* from "PATH"` at the top of the file (before any other statement). After any non-`use`, non-blank, non-comment statement appears, further `use` statements are a compile error.
- `PATH` is always relative to the importing file's directory. Leading `./` and `../` are allowed.
- `.chatter` is implicitly appended — the user writes `from "math"`, the loader reads `math.chatter`.
- Path matching is case-sensitive.
- Missing file → compile error `cannot find module "PATH"` (uses the exact string the user wrote).

**Export**: `export` is an optional modifier on `function`, `constant`, `struct` / `mutable struct`, and `type` declarations. Anything not exported is private: usable within its own module, invisible to importers. `export` followed by anything else → parse error `'export' must be followed by 'function', 'constant', 'struct', 'mutable struct', or 'type'`.

**Exported constants** — `export constant NAME is EXPR` (including `export constant NAME is the result of CALL`):
- **Direct module top level only.** Inside a function body or any block (`if`, `repeat`, …) → compile error `'export constant' may only appear at module top level`.
- **Variables cannot be exported**: `export variable …` → parse error `cannot export a variable — only constants can be exported (use 'export constant')`.
- **Type must be statically known** — otherwise compile error `exported constant 'X' must have a type known at compile time` (e.g. `export constant c is it` where `it`'s type is unknown). Importers therefore always get full compile-time type checking. `the result of CALL` always has a known type.
- **Imported with the ordinary `use NAME from "PATH"`**; the imported name behaves exactly like a local module-top-level `constant` — readable at the importer's top level *and* inside its function bodies; `change NAME to …` is a compile error; shares the unified namespace (collision with a local constant / variable / function / struct / alias or another import → `name 'X' is already defined`). Unused → `unused import 'X'` warning.
- **Aggregates are shared and mutable**: `constant` freezes the *binding*, not the aggregate. An exported list / unique list / dictionary / mutable struct is one object; mutations by any importer (`append 4 to table`) are visible to the exporting module and every other importer.
- **Initialisation**: the exporter's top level runs before the importer's (existing dependency post-order), so the value is always initialised before any importer code reads it.
- Importing a constant (like importing a function) implicitly brings the exporter's exported structs along so struct-typed constants' fields resolve.
- **Internals**: `CompiledModule.constantExports: Map<name, ImportedConstant { mangled: '<moduleId>::<name>', type }>`; the loader passes `constantImports` to the importer's compiler, which binds the local name in the top-level scope and has the `rewriteInstrs` post-pass redirect `LOAD`s of that name to the exporter's mangled global. No VM changes.
- **Implicit struct imports never collide** (applies to functions too): structs pulled in implicitly alongside an imported function/constant don't count as user-listed names, so `use mk, Point from "geom"` (function before its struct) works; a later explicit import of the same struct is a no-op, and an explicit import of a different thing with that name replaces the implicit struct.

**Binding rules**:
- Imported names live in the importing module's top-level scope alongside local functions.
- `use X, X from "m"` (duplicate in one use) → compile error.
- Importing a name that collides with a local function or another imported name → compile error `name 'X' is already defined`.
- Importing a name the target module does not export → compile error `module "PATH" does not export 'X'` (same message whether the function doesn't exist at all or just isn't exported).

**Top-level side effects**: a module's non-function, non-`use` statements execute exactly once the first time the module is imported. Ordering is dependency post-order: dependencies' top-level code runs before any importer's. Subsequent imports are cached (no re-run).

**Circular imports**: detected at compile time. Error message is `circular import: A → B → A` showing the user-written path of each hop.

**`it` semantics**: top-level `it` is per-module-scope conceptually (each module's init runs as its own top-level). Imported functions still follow the existing per-frame `it` rule when called.

**Internals (non-user-visible)**:
- Each module is assigned a sequential id `m0`, `m1`, … (`m0` = entry).
- Function names are mangled to `<moduleId>::<name>` inside the emitted bytecode; imported names resolve to the defining module's mangled form. The VM only ever sees mangled names; compile and runtime errors still mention the user-facing unqualified name.
- Top-level `constant`/`variable` bindings are also mangled by module to prevent cross-module collision. At runtime the `LOAD` op consults only the current frame and the bottom frame (frame[0] = combined module top-level), enforcing lexical scope. Imported-function closures reach their home-module top-level bindings via the mangled name in frame[0].
- The combined `main` is the concatenation of every non-entry module's top-level instructions (in DFS post-order) followed by the entry's top-level. `JUMP`/`JUMP_IF_FALSE`/`JUMP_BOOL_OP` targets are rewritten by the loader when blocks are concatenated. No new VM opcodes were needed.
- Loader lives in `src/moduleLoader.ts`; entry point `loadProgram(entryFilePath) → BytecodeProgram`. `CLI` calls `loadProgram`.

**Standard library imports (`std:` prefix)**: `use NAMES from "std:MODULENAME"` loads a bundled stdlib module.
- `MODULENAME` is a bare module name — no slashes, no `..`, no `.chatter` extension. Violations → compile error `invalid stdlib import "std:..."` (with a per-rule reason).
- The default stdlib directory is resolved as `path.resolve(__dirname, '..', 'stdlib')` relative to `src/moduleLoader.ts`. In dev that's `<repo>/stdlib/`; when installed as a package, `stdlib/` ships as a sibling of `dist/` (listed in `package.json` `files`). Missing module file → standard `cannot find module "std:NAME"` error.
- `loadProgram(entryPath, { stdlibDir })` accepts an override for tests.
- Stdlib modules participate in the same module graph (cycle detection, export checks, mangling). Relative `use` from inside a stdlib module resolves against the stdlib file's own directory. Stdlib modules are keyed in the loader's registry by the synthetic string `std:<NAME>` rather than their absolute filesystem path; because `std:` cannot appear in an absolute path, collisions with a coincidentally-named user file are impossible.
- Placeholder module lives at `stdlib/placeholder.chatter` as proof-of-life. Real stdlib modules: `stdlib/string.chatter` (e.g. `parse`, `trim`, `split`, `starts_with`, `make_list_from_string` — returns a fresh `list of string` of the input's characters; `""` → empty list, ...), `stdlib/math.chatter` (`largest_number` / `smallest_number` — exported constants ±(2^53 − 1), the bounds of `number`; `min`, `max`, `abs`, `sum`, `product`, `sign`, `isqrt` — `isqrt` is floor integer square root via Newton's method; runtime error on negative input; safe up to 2^53 − 1), `stdlib/list.chatter` (`wrap`, `range`, `uniquify`, `clone_unique_list`, `enlist`, `add_range` — `add_range ORIGIN to DESTINATION` appends every element of ORIGIN to DESTINATION in place; ORIGIN is unchanged; `add_range xs to xs` duplicates xs's original contents once), `stdlib/dictionary.chatter` (`value_or`), `stdlib/set.chatter` (`union`, `intersection`, `difference` — generic set-theoretic ops on `unique list of T`; all return fresh unique lists, inputs never mutated; union preserves left order then novel right elements, intersection and difference both preserve left order; `difference A with B` is asymmetric A − B), `stdlib/linked_list.chatter` (`Node`, `LinkedList`, `make_linked_list_with`, `prepend`, `append`, `insert_after`, `insert_before`, `remove_node`, `size_of`, `is_empty`, `head`, `tail`, `contains_in`, `to_list`, `remove_first`, `remove_last`, `clear` — generic mutable **doubly**-linked lists (`Node` has `value`, `next`, `previous`); prepend/append/insert/remove/remove_first/remove_last are all O(1). `insert_after LIST after NODE with V` / `insert_before LIST before NODE with V` return the new node and update tail/head at the ends. `remove_node NODE from LIST` unlinks NODE (void), updates head/tail, and resets NODE's `next`/`previous` to none. Node-taking functions trust the caller that NODE belongs to LIST (unchecked; a foreign or already-removed node corrupts the list). `remove_first`/`remove_last` inline the unlinking because v1 generic functions cannot call other generic functions), `stdlib/queue.chatter` (`Queue`, `make_queue_with`, `enqueue`, `dequeue`, `peek`, `size_of`, `is_empty`, `clear` — generic mutable FIFO queues backed by linked lists; enqueue/dequeue/peek/size/is_empty/clear are O(1)), `stdlib/priority_queue.chatter` (`PriorityQueue`, `PriorityQueueNode`, `make_priority_queue_with`, `enqueue`, `dequeue`, `peek`, `peek_priority`, `size_of`, `is_empty`, `clear` — generic mutable min-priority queues backed by a skip list. `enqueue QUEUE with VALUE priority NUMBER`; lowest priority number dequeues first; equal priorities dequeue FIFO. Expected O(log n) enqueue, O(levels) dequeue, O(1) peek/size. Chatter has no RNG, so node levels come from a fixed table of 1024 pre-generated geometric levels (p = 1/2, cap 16) walked by a per-queue `cursor` — deterministic. The table is stored in each queue's `levels` field because of the imported-generic scoping bug below. Exports the same names as `std:queue` (`enqueue`, `dequeue`, …), so the two can't be imported into one file until `use X as Y` exists).

**Not in v1 (deferred)**: `use X as Y` renaming, exporting `variable`s (deliberately unsupported), package-style paths (no `./` or `../`), re-exports, dynamic imports, circular imports with partial-module semantics.

### File I/O (read-only, v1)
- **`lines of file EXPR`** — expression form. `EXPR` must be `string` (compile error otherwise). Returns a fresh **mutable** `list of string`. Line-splitting: any `\n` or `\r\n` is a separator; exactly one trailing newline is stripped (so `"a\nb\n"` → `["a", "b"]`). Empty file → empty list. Leading/internal blank lines are preserved as empty strings.
- **`read file EXPR`** — statement form, sugar for `constant it is lines of file EXPR`. Updates `it` with the same list. Does NOT introduce a named binding.
- **Path resolution**: relative paths are resolved against `process.cwd()` at runtime (where the `chatter` CLI was invoked). Absolute paths work normally.
- **Errors**: file not found, permission denied, etc. surface as runtime error `"could not read file '<path>': <code-or-message>"`.
- **Writing files** is future work.

### Strings (v1: tiers 1+2, plus char primitives)
- **Concat** `&` — binary OP, **lower precedence than `+`/`-`** (own level between equality and additive), left-assoc. Both sides coerced to string (`String(n)` for numbers, `"true"`/`"false"` for booleans, `say`-style `[...]` formatter for lists). Always returns string. Never a type error. Example: `"x=" & 1 + 2` → `"x=3"` because `+` binds tighter than `&`.
- **`length of S`** — polymorphic with list; returns character count.
- **`S is empty`** / **`S is not empty`** — polymorphic with list; true iff `length of S` equals 0 (respectively > 0). Compile error when `S` is statically known to be non-string and non-list; runtime error ("'is empty' requires a string or list, got X") when the static type is unknown and the value is neither. Does NOT update `it`.
- **`length of X` / `X is empty` on structs with a `length` field.** `length` followed by `of` always parses as the length expression; when `X`'s static type is a struct or mutable struct (including generic instantiations) with a field named `length`, the compiler lowers it to a read of that field (`STRUCT_GET` / `MUTABLE_STRUCT_GET`). Likewise `X is empty` / `X is not empty` / `expect X to be empty` / `to not be empty` lower to `length of X is 0` when the field is a `number`. A struct without a `length` field → compile error (`… a struct needs a 'length' field to be tested with 'is empty'`); a non-number `length` field → compile error. Decided **statically only**: when `X`'s type is unknown at compile time, the ordinary `LENGTH` / `IS_EMPTY` ops run and reject structs at runtime. `std:queue`'s `Queue` and `std:linked_list`'s `LinkedList` both keep a cached `length` field, so `length of queue` and `queue is empty` are O(1).
- **`S contains T`** — polymorphic with list; both sides must be strings (enforced statically when LHS type is known-string; runtime error otherwise). `""` contains `""` → true.
- **`character N of S`** — 1-indexed char access; OOB/non-string/non-number → runtime error. `N` may use the `end` index sentinel (see below).
- **`characters A to B of S`** — inclusive substring. `A > B` → `""`. `A < 1` or `B > length` → runtime error. Both `A` and `B` may use the `end` index sentinel (see below).
- **`last character of S`** — sugar (parses to a dedicated AST node). Empty string → runtime error. Uses a compiler temp to avoid double-evaluating the target (parallel with `last item of`). (Note: there is no `first character of` sugar — use `character 1 of S` instead. `first` is an ordinary identifier.)
- **Character primitives (Phase 1)**:
  - **`code of S`** — expression form. Returns the Unicode code point (0..0x10FFFF) of a single-code-point string. Runtime error on empty or multi-code-point strings. `code` is **not** a reserved keyword — parsed contextually when followed by `of`; any existing user variable named `code` still works (e.g. `constant code is 5` / `say code`). Compile error when `S` is statically non-string. Does NOT update `it`.
  - **`character of N`** — expression form (parallel to the existing `character N of S`; disambiguated by `of` coming immediately after `character`). Returns a one-code-point string built from code point `N`. Runtime error on non-integer, negative, `> 0x10FFFF`, or surrogate halves `0xD800..0xDFFF`. Compile error when `N` is statically non-number. Does NOT update `it`.
  - **Char-class predicates** (infix at `is` precedence):
    - `S is a digit` — true iff `S` is a single-code-point string whose code point is in `'0'..'9'` (0x30..0x39).
    - `S is a letter` — true iff single-code-point string in `'A'..'Z'` or `'a'..'z'`.
    - `S is whitespace` — true iff single-code-point string equal to space (0x20), tab (0x09), LF (0x0A), or CR (0x0D).
    - Runtime error on empty or multi-code-point `S`; compile error when statically non-string.
    - `a`, `digit`, `letter`, `whitespace` are **not** reserved; parsed contextually after `is` / `is a`. These are boolean expressions and do not update `it`.
- **Static checks**: `character/characters/last character of X` with statically-known non-string `X` → compile error. `contains` with string LHS + non-string RHS (static) → compile error.

### `end` index sentinel
Inside the **index slot** of `character N of S`, `characters A to B of S`, and `item N of L`, the bare identifier `end` is sugar for "length of the target" (the value to the right of `of`). It participates in arithmetic like a normal number: `character end - 1 of S`, `characters end - 2 to end of S`, `item end of L`, `character end / 2 of S`, etc.

Scoping: `end` is lexically bound to the **nearest enclosing index slot's target**. So in `character end of (characters 1 to end of s)` the outer `end` is the length of the (already-computed) substring, the inner `end` is the length of `s`. Each index slot gets its own scope.

Evaluation: the target is evaluated exactly once per indexable expression; the length is computed once and reused for every `end` occurrence in that index slot (compiler-emitted temp, parallel with `last item of` / `last character of`).

Shadowing: inside an index slot `end` is **always** the sentinel — it does not resolve to any user binding. Outside an index slot, `end` remains a reserved keyword (block terminator) and does not name a value.

Errors: `end` outside an index slot → parse error (reserved keyword, unchanged from before the feature). Arithmetic with `end` that produces an out-of-range index → the same runtime "Index out of range" error as a literal OOB index.
- **`&` is the only new OP token.** Lexer change: `+-*/&`.

### Lists (v1)
- **Literals**: `list of EXPR (, EXPR)*` (nonempty, at least one element) — element type inferred/checked; `empty list of TYPE` (element type required).
- **Read ops (expressions)**:
  - `item N of L` — 1-indexed access; OOB / non-list / non-number index → runtime error. `N` may use the `end` index sentinel (see below).
  - `last item of L` — sugar for `item (length) of L`; empty → runtime error. (No `first item of L` sugar — use `item 1 of L`.)
  - `items A to B of L` — inclusive slice; returns a fresh **copy** (a new list — mutating it does not affect `L`). `A > B` → empty list. Both bounds may use the `end` index sentinel (`items 3 to end - 3 of L`). Optional leading `the`. Parallel to `characters A to B of S`.
  - `length of L` — returns number.
  - `L is empty` / `L is not empty` — polymorphic with string; same semantics (and same compile/runtime checks) as the string form.
  - `L contains V` — binary predicate at equality precedence (same level as `is`); left-associative.
  - `X does not contain V` — negated `contains`, polymorphic over every `contains` target (string, list, unique list, dictionary). Parsed at the same precedence as `contains` and desugared to `not (X contains V)`, so the same static/runtime type checks apply. `does` and `contain` are **not** reserved: only the exact sequence `does not contain` in operator position is recognised (`variable does is 1` still works). `expect X does not contain V` echoes its source on failure like any predicate.
  - `of` on the right-hand side binds tight — `item 3 of L + 1` means `(item 3 of L) + 1`.
- **Mutation statements** (emit compile error for non-list / non-existent bindings). `NAME` in these forms may be any **mutation target** — see "Mutation targets" below:
  - `append EXPR to NAME`
  - `prepend EXPR to NAME`
  - `insert EXPR at EXPR in NAME` (position 1..length+1; length+1 == append)
  - `remove item EXPR from NAME`
  - `change item EXPR of NAME to EXPR`
  - Element type mismatches: compile error when statically known; else runtime error. None update `it`.
- **Iteration**: `repeat with x in L ... end [repeat]` — block-scoped, read-only per iteration; `change x to ...` → compile error; empty list → zero iterations. Implemented as an index-based desugared loop (LENGTH + LIST_GET) using `_rep_list_*`, `_rep_idx_*`, `_rep_len_*` temps.
- **Reference semantics**: lists are references. `constant b is a` aliases. Passing to a function aliases. Mutating through any alias is visible through all.
- **Internal type representation**: `ChatterType` (`src/types.ts`) is recursive: `{kind:'scalar', name}`, `{kind:'list', element}`, `{kind:'uniqueList', element}`, `{kind:'dict', keyType, valueType}`, plus struct, mutableStruct, typeVar, and optional kinds. Used uniformly in bindings, signatures, param/return annotations, staticType. AST types: `TypeAnnotation` (same shape minus `kind`) for `FunctionParam.paramType` and `FunctionDeclaration.returnType`.

### Unique lists (v1)
A **unique list** is a "set" data structure (no duplicate values) spelled `unique list of T` to avoid the keyword clash with the `constant` binding form. Like lists, unique lists are mutable references; like sets, they enforce uniqueness via value equality and offer no random access. Element type `T` may be any type. Insertion order is always preserved (iteration yields elements in the order they were first added).

- **Literals**:
  - `unique list of EXPR (, EXPR)*` — nonempty literal. Duplicate values in the literal are **silently dropped at creation time**, preserving the position of the first occurrence (so `unique list of 1, 2, 1, 3, 2` becomes `[1, 2, 3]`).
  - `empty unique list of T` — empty literal; element type required.
- **Type annotation**: `unique list of T` is allowed in parameter type annotations and as the return type of typed functions.
- **Read ops (expressions)** — all polymorphic with `list` and (where noted) `string`:
  - `length of S` — returns count.
  - `S is empty` / `S is not empty` — polymorphic with string/list.
  - `S contains V` — element type must match. **O(1)** for unique lists (hash lookup); linear for plain lists / strings.
  - `repeat with x in S ... end repeat` — iterates in insertion order; same scoping rules as list iteration.
  - **No random access**: `item N of S`, `last item of S`, `change item N of S to V` all → compile error mentioning "random access".
- **Mutation statements**:
  - `add EXPR to NAME` — adds `EXPR` if not already present (value equality). **No-op if present.** Element-type mismatch is a compile error when statically known; runtime error otherwise. Targeting a `list` binding with `add` → compile error pointing at `append` / `prepend` / `insert at`.
  - `remove EXPR from NAME` — removes `EXPR` by value. **No-op if absent (no error).** Element-type mismatch is a compile error / runtime error like `add`. Targeting a `list` binding with `remove EXPR from …` → compile error pointing at `remove item N from NAME`.
  - The list-only mutations (`append`, `prepend`, `insert at`, `change item N of`) targeting a unique list → compile error mentioning unique list.
  - Neither `add` nor `remove EXPR from …` updates `it`.
  - Both work on any binding kind (`constant`, `variable`, `param`) — the underlying unique list is mutable through aliases just like a regular list.
- **Equality** (`is` / `is not`) — extends to unique lists:
  - **unique list ↔ unique list**: equal iff same element type, same size, every element of one is contained in the other (order-independent set equality).
  - **unique list ↔ list** (either direction): equal iff same element type, same size, same elements **in same insertion / index order** (intersection of list and unique-list semantics).
  - **list ↔ list**: structural: equal iff same element type, same length, and equal elements in the same order (recursively).
  - Mismatched element types between aggregates → static compile error.
- **Type compatibility**: `unique list of T` and `list of T` are **distinct kinds**. A `list of T` arg cannot be passed to a `unique list of T` param (compile error), and vice versa. Returning the wrong kind from a typed function → compile error.
- **Reference semantics & aliasing**: identical to `list` — `constant b is a`, function-arg passing, and storing in another binding all alias the same underlying `items` array. Mutations through any alias are visible everywhere.
- **Iteration during mutation**: undefined behavior (same as list).
- **Formatting**: `say uniqueList` and `uniqueList & "..."` use the same `[1, 2, 3]` formatter as list. Users introspect via `length`, `contains`, and iteration.
- **Static type checker**: arithmetic / comparison / logical / `not` / `if` / `while` / bare-`expect` operands of known unique-list type → compile error (parallel to existing list checks).
- **Internal**: `ChatterUniqueList = { kind:'uniqueList'; element; items: Map<string, ChatterValue>; _iterCache?: ChatterValue[] }`. Uniqueness enforced via a canonical-key hash (O(1) `add` / `remove` / `contains`). Map insertion order is preserved by the JS spec, so iteration order remains "first-add-wins". A lazy `_iterCache` materializes values into an indexed array for `LIST_GET`-based iteration; mutations clear the cache. Var type-locking records `uniqueList:T` (parallel to `list:T`).

### Structs (v1)
Plain-old-data aggregates: named fields, no methods, **immutable** (copy-on-update via `with`).

**Declaration**:
```
struct Point
    number x
    number y
end struct
```
- Body is an indented block of `TYPE FIELDNAME` lines (struct fields use the same type annotation grammar as params, including `list of T`, `unique list of T`, and other structs).
- At least one field is required (`ERROR: must have at least one field`). Duplicate field names → compile error. Empty body (no INDENT) is permitted by the parser but rejected by the compiler.
- `export struct Name ... end struct` exports the struct (parallel to `export function`).
- Forward references are allowed within a module: `struct Outer` may reference a `struct Inner` declared later in the same file.
- Self- and mutually-recursive struct types are rejected: `ERROR: circular struct: A → B → A` (DFS through both `struct` field types and `struct:` elements inside list/uniqueList fields).

**Type annotations**: a struct is referenced by its bare name in any type position (param, return, struct field, list element, dictionary key/value). The `struct Name` form (used in earlier versions) is no longer accepted in references — use just `Name`. The `struct` keyword now appears only in *declarations* (`struct Point ... end struct`).

**Construction** — `make NAME with FIELD VALUE (, FIELD VALUE)*`:
- Every declared field must be provided exactly once. Missing → `make X missing field 'F'`. Unknown field → `struct 'X' has no field 'F'`. Duplicate → `duplicate field 'F' in make X`.
- Values are statically type-checked when knowable.
- Greedy parse: comma-separated pairs are part of the same `make`. Without a comma, the parser closes the make and applies any further `with` as a postfix update on the result.

**Field access** — `FIELD of EXPR` (e.g. `x of p`). Parsed contextually when an `IDENT of EXPR` appears outside an indexing slot. Unknown field on a known-struct target → compile error.

**Update sugar** — `EXPR with FIELD VALUE (, FIELD VALUE)*` returns a fresh struct copy with the listed fields replaced. Original value is unchanged. Unknown field, type mismatch, or duplicate update field → compile error. `with` on a known-non-struct LHS → compile error.

**Equality**: same-struct compare → field-by-field equality (recursively, struct/list/scalar). Cross-struct compare known statically → compile error (`Type mismatch: cannot compare struct A and struct B`). Cross-type runtime compare → runtime `Type mismatch`.

**Display / `say` / `&` concat**: format is `Type(F: V, F: V, …)`. String fields are quoted (`"..."`), numbers/booleans bare, nested lists/structs recursively formatted. Same formatter used by `say` and string concat (`&`).

**Operators that reject structs (statically when possible)**:
- Arithmetic (`+ - * / ** mod`) → CE `arithmetic requires numbers, got struct X`.
- Comparison (`<`, `<=`, `>`, `>=`) → CE `comparison requires numbers, got struct X`.
- Logical (`and`/`or`/`not`) → CE.
- `if` / `while` / `expect` predicate → CE.
- `is empty` / `length of` / `contains` → CE (struct is neither a string nor a list).

**In collections**: `list of P`, `unique list of P` work. Unique-list dedup uses recursive struct equality. Iteration (`repeat with x in ps`) binds `x` to a value of struct type so field access works inside the body.

**Modules**: `export struct` makes a struct available to importers. Importing an unexported struct → `module "PATH" does not export 'X'`. Imports use the same `use Name from "..."` form for both functions and structs (resolved by what the dep exports).

**Internal representation**: structs carry a mangled type name `<moduleId>::<Name>`. The compiler emits the mangled form in `MAKE_STRUCT { typeName, fieldNames }`; the VM stores fields as an insertion-ordered list of `[name, value]` pairs (`ChatterStruct`). Bytecode metadata carries element types as `ChatterType` objects. The `formatValue` printer un-mangles for display.

**Bytecode ops** (already documented in "Bytecode instructions" below): `MAKE_STRUCT`, `STRUCT_GET`, `STRUCT_WITH`. Equality is handled by the existing polymorphic `EQ`/`NEQ` ops via `aggregateEquals`.

**Out of scope (v2+)**: methods/dispatch, pattern matching/destructuring, optional fields/defaults, anonymous struct literals, mutation, recursive struct types (would require nullable/option types).

### Generic structs (v1)
Struct declarations may declare type variables after the name: `struct Pair over T` or `export struct Tagged over T and U`. Type variables are valid anywhere type annotations are valid inside the generic struct body, including collection types and other generic struct instantiations (`Pair of T`). Type annotations elsewhere instantiate generic structs as `Name of T (and U)*`.

Construction stays inference-only: write `make Pair with first 1, second 2`; explicit constructor type args such as `make Pair of number with ...` are parse errors. The compiler infers type variables by unifying generic field declarations with statically known field value types, rejects inconsistent bindings (`Type mismatch: cannot bind T to both number and string (in 'make Pair')`) or unbound type variables, and monomorphizes each concrete instantiation to `<moduleId>::<Name>$<arg...>` for the VM. User-facing formatting drops the `$...` suffix.

Generic struct instantiations are distinct types: `Pair of number` and `Pair of string` cannot be compared statically. Same-instantiation values compare field-by-field; runtime cross-instantiation comparison still raises the existing `Type mismatch`. Field access and `with` use the substituted field metadata; `with` preserves the instantiation and reports `Type mismatch: cannot update 'field' from X to Y` on type-changing updates. Recursive generic struct instantiations are rejected by the existing circular-struct DFS. Exported generic structs import normally and remain owned by their declaring module for mangling. Generic function inference walks generic struct arguments, so `function first_of over T takes Pair of T p returns T` infers `T` from `Pair of number`.

**Out of scope (Phase 2+)**: explicit constructor/type-annotation type-arg syntax at `make` sites, recursive generic structs (blocked on optional/nullable types), and variance/subtyping.

### Mutable structs (v1)
Mutable structs are reference-identity aggregates declared with `mutable struct Name ... end struct` or `export mutable struct Name ...`; generic declarations use `mutable struct Node over T (and U)*`. A module cannot declare both mutable and immutable structs with the same name (`duplicate struct name 'Foo'`). Type annotations reference mutable structs by their plain name (`Name` or `Name of T`); the compiler looks up the declaration to decide whether the type is immutable `struct` or `mutableStruct` (code prefix `mstruct:`). Writing `mutable Name` at a type-use site is rejected as redundant. Error messages still render mutable types with a `mutable` prefix (for example `mutable Point`) so humans can distinguish mutable from immutable types.

Construction uses the same `make NAME with ...` syntax and formatting displays the same `Type(field: value, ...)` shape (without the word `mutable`). Assignment, arguments, returns, collection elements, dict values, optional payloads, aliases, and struct fields all preserve reference semantics. `with` on a mutable struct returns a fresh mutable struct instance with new identity; the original is unchanged.

Field mutation is statement-only: `change FIELD of NAME to VALUE` works through constants, variables, and params when `NAME` is a mutable struct reference. Immutable targets compile-error with `cannot mutate immutable struct Point — use 'with' for copy-on-update`; unknown fields and wrong field types are compile errors when statically known, otherwise runtime checks validate the mutable target/field. Arithmetic sugar also targets numeric fields: `add X to FIELD of NAME`, `subtract X from FIELD of NAME`, `multiply FIELD of NAME by X`, `divide FIELD of NAME by X`; target references are evaluated once. These statements do not update `it`.

Equality for the same mutable struct type/instantiation is reference identity. Different mutable types, different generic instantiations, or mutable-vs-immutable comparisons are type mismatches. Compile-time-known mutable struct operands are rejected by arithmetic/comparison/logical/control predicates and `length`/`contains`/`is empty`, parallel to immutable structs. Optional cycle relaxation allows `optional Node of T next` when `Node` is declared mutable, but non-optional mutable self-cycles are rejected. Mutable structs may be list/unique-list elements and dictionary values, but dictionary keys cannot be mutable structs (`dictionary keys cannot be mutable struct`). Runtime formatting detects repeated mutable instances during one recursive pass and renders `<cycle>`.

Bytecode/runtime: `MAKE_MUTABLE_STRUCT`, `MUTABLE_STRUCT_GET`, `MUTABLE_STRUCT_WITH`, and `MUTABLE_STRUCT_SET` operate on `ChatterMutableStruct { kind:'mutableStruct'; typeName; fields }`; `formatValue` and `aggregateEquals` handle mutable reference identity and cycles.

### Type aliases (v1)
Naming sugar for any type annotation. Pure compile-time — no runtime representation, no bytecode changes.

- **Syntax**: `type NAME is TYPEEXPR` at module top level. `export type NAME is TYPEEXPR` exports the alias for use by other modules.
- **TYPEEXPR**: anything legal as a type annotation — scalars (`number` / `string` / `boolean`), `list of T`, `unique list of T`, `dictionary from K to V`, struct refs (bare name or `struct Point`), and other alias names (alias-of-alias is allowed).
- **Module top-level only.** A `type` declaration inside a function body → parse error `'type' alias declarations may only appear at module top level`.
- **Single namespace.** Alias names share the namespace with structs, functions, and imported names. Collision → compile error `name 'X' is already defined`.
- **Forward references within a module are allowed** (parallel to forward struct refs). `type Coord is Point` may appear before `struct Point`.
- **Cycle detection** via DFS through alias bodies: `type A is B / type B is A` → compile error `circular type alias: A → B → A`. Self-cycle `type A is A` → `circular type alias: A → A`.
- **`type` is a contextual keyword** (not reserved): only `type IDENT is …` at statement start declares an alias; otherwise `type` is an ordinary identifier / function name.
- **Aliases may reference imported names**: `use Point from "geom"` then `type P is Point` is legal. Aliases of imported structs, imported aliases, or complex types containing imported structs (e.g. `type HeightMap is dictionary from Point to unique list of Point`) all work — the compiler resolves them using the already-registered mangled names.
- **`export type` + `use ... from`** work just like functions/structs. The exported alias is shipped as its fully-expanded `ChatterType` so importers don't need to walk the source's alias chain. Mangled per-module like structs (`<moduleId>::<Name>`).
- **Error messages always print the expanded form.** `function f takes Counts c` where `type Counts is dictionary from string to number` and the caller passes a `list of number` → error says `expected dictionary from string to number, got list of number`, NOT `expected Counts`. Multiple aliases of the same underlying type therefore look identical in errors, which is the right call (avoids confusion).
- **Aliases work in every type-annotation position**: function params, function returns, struct fields, list / unique-list element type, dictionary key and value types, and the bodies of other aliases. An alias may expand to a nested collection (e.g. `type Inner is list of number` then `list of Inner`).
- **Out of scope (v2+)**: function-local aliases, `type` as an expression-level construct, aliases that introduce nominal distinctions (newtypes).

### Optionals (v1)
An **optional** wraps any type T as `optional T` — a value that is either present (holding a T) or absent (`none`). Optional types support flow-typing-based narrowing so the compiler tracks whether the value is definitely present before allowing use.

**Type annotation**: `optional T` in any type position (param, return, struct field, list element type, dict value type). Nesting `optional optional T` → parse error `redundant optional`. Dictionary keys may not be optional (`dictionary keys cannot be optional`).

**Literal**: `none` — the absent value. Has no standalone type; legal only when the surrounding slot provides `optional T` context (function return, argument, struct field, list element, dict value). `constant x is none` / `variable y is none` / standalone use → compile error `cannot infer type of none`.

**Typed absent literal**: `empty optional T` — an absent optional whose type is spelled out, so it works anywhere an expression does (no surrounding `optional T` slot needed): `constant no_number is empty optional number`, `variable x is empty optional Point` (then `change x to 5` / `change x to none` as usual), `show empty optional number`. Parsed in the `empty` primary branch as a `NoneLiteral` carrying `optionalType` (the whole `optional T` annotation), so every existing `none` code path (equality, `is none`, narrowing, auto-wrap) applies; compiles to `PUSH_NONE`. Its static type is `optional T`, checked like any other value (passing `empty optional number` to an `optional string` param → type mismatch; `empty optional optional T` → `redundant optional`). `empty ALIAS` also accepts an alias of an optional type (`type MaybeN is optional number` / `empty MaybeN`).
- **Disambiguation with `is empty`**: `x is empty optional T` / `x is not empty optional T` / `expect x to be empty optional T` / `to not be …` parse as **equality with the typed none** (same as `is none` / `is not none`, plus a static check that the optional types match), not as the emptiness predicate — the parser peeks for `optional` after `empty`. Bare `x is empty` on an optional stays a compile error, with the hint `use 'is none' to test whether an optional is absent`. The bare-`none` error now reads `cannot infer type of none — give it a type with 'empty optional T' (e.g. 'empty optional number')`.

**Type system**:
- `optional T` is distinct from `T`. Known optional operands to arithmetic/comparison/logical/if/while/length/contains/is empty → compile error unless narrowed.
- `ChatterType` gains `{ kind: 'optional'; element: ChatterType }`. `typeCode` encodes as `opt:<inner>`. `typeToString` renders as `optional T`.

**Auto-wrapping**: a bare `T` value is implicitly wrapped (`WRAP_OPTIONAL`) when placed into an `optional T` slot (function return, argument, struct field, list element, dict value — including values stored by `append` / `prepend` / `insert at` / `change item` into a `list of optional T`, `add` into a `unique list of optional T`, and `change value of` into a `dictionary … to optional V`). Bare `none` is likewise accepted in those mutation slots. The compiler emits WRAP_OPTIONAL in these positions (`compileExprWithExpected` / `compileElementValue`); nothing changes for the user's source.

**Flow-typing narrowing**: the compiler maintains a stack of narrowing maps. When a variable of type `optional T` is narrowed, its static type becomes `T` and the compiler emits `UNWRAP_OPTIONAL` on load. Narrowing patterns:
- `if x is not none ... end if` — x narrowed to T in body.
- `if x is none ... else BODY` — x narrowed to T in else body.
- `if x is none; return; end if; ...` — after the if (none-branch terminates), x narrowed for rest of block.
- `if x is not none and PREDICATE` — x narrowed inside PREDICATE RHS.
- `x is not none` appearing **anywhere in an `and` chain** that forms an `if` / `else if` / `repeat while` condition narrows x in that body (e.g. `repeat while cur is not none and value of cur is less than n`).
- `repeat while x is not none ... end repeat` — x narrowed to T in the loop body.
- `expect x is not none` — x narrowed for rest of block.
- `it` can also be narrowed via the same patterns using the `__it__` key. Any statement that updates `it` (typed call, `the result of`, `sort`, statement-form HOFs, `read file`) drops its narrowing; void calls don't. A narrowing of the outer `it` does not apply inside HOF bodies, where `it` is the element.
- Narrowing is invalidated by `change x to ...` on the same variable. A `change x` **anywhere inside a `repeat` body** (including nested blocks) drops x's narrowing before the loop's condition and body are compiled, and it stays dropped after the loop. The same goes for `it` when the body updates it. Header expressions evaluated once (`repeat it times`, range bounds, `in LIST`) still see the pre-loop narrowing.
- **Soundness rules**: narrowing after an `if` is exactly what holds on *every* path that reaches the next statement (each arm that does not end in `return` / `fail` / `exit repeat` / `next repeat` / etc., plus the no-match fallthrough when there is no `else`). A `change x` inside an arm only affects that arm, so `if … / change x to y / next repeat / end if` leaves x narrowed after the `if`. Every `repeat` body has its own narrowing scope (it may run zero times), so narrowings established inside a loop body never outlive the loop. So `if x is none` + a body that falls through does NOT narrow `x` afterwards. Each function body starts with an empty narrowing stack — narrowings never leak between functions or from module top level into a function This includes generic function bodies, both at validation and at each per-instantiation compile (which happens mid-way through compiling the caller).

**Equality semantics**:
- `opt is none` / `opt is not none` — tests presence; emits `IS_NONE` / `IS_NONE NOT`.
- `opt is VALUE` where opt: `optional T` and VALUE: `T` — lenient comparison; true iff present and inner equals value. VM `aggregateEquals` handles unwrapping.
- `optional T` == `optional T` — structural (both none→true, one none→false, both present→recursive equality).
- `optional T` vs `optional U` (T≠U) → compile error `Type mismatch: cannot compare optional T and optional U`.

**Struct cycle relaxation**: optional field edges are skipped in the DFS struct cycle check. `struct Node { optional Node next }` is legal; `struct Bad { Bad next }` is still rejected.

**Collections**: `list of optional T`, `unique list of optional T`, and `dictionary from K to optional V` are all legal. `optional` wrapping a collection type (`optional list of T`) is also legal.

**Formatting**: present optional formats as the inner value (using the standard formatter); absent formats as the literal string `none`. Both `say` and `&` concat use this.

**Runtime representation**: `ChatterOptional = { kind:'optional'; present: boolean; value?: ChatterValue; element: ChatterType }`. Added to `ChatterValue` union in `vm.ts`.

**Exported/imported**: optional return types and param types work across modules via the standard import/export mechanism. The `optional` kind is serialized as part of the `ChatterType` in signatures.

**Out of scope (v2+)**: pattern matching (`match`), optional chaining, `variable`/`constant` type annotations, nullable dict keys, `otherwise` clause.

### Dictionaries (v1)
A **dictionary** is a hash-backed key→value map spelled `dictionary from K to V`. Like lists and unique lists, dictionaries are mutable references; assignment, parameter passing, and returning all alias the same underlying storage. Iteration yields entries in insertion order (first-set-wins; overwriting a key keeps its original position).

- **Type spelling**: `dictionary from K to V`.
  - K: scalar (`number` / `string` / `boolean`) or immutable struct type — mutable structs are rejected as keys. (**Undocumented-until-now quirk:** the compiler currently also accepts `list of T` keys, and immutable structs with list fields; keys are hashed structurally by content at insertion time. Mutating such a key's list after insertion leaves a stale hash — undefined behaviour. Open question whether to reject list keys at compile time.)
  - V: any type, including nested collections — `dictionary from string to list of T`, `dictionary from string to dictionary from …`, `list of dictionary …`, etc.
- **Literals**:
  - `empty dictionary from K to V` — empty literal; both types required.
  - `dictionary K1 to V1, K2 to V2, ...` — nonempty literal. All keys share one type, all values share one type. Duplicate keys at literal-creation time **silently keep the last** (not the first — matches the natural left-to-right `change value of … to …` semantics).
- **Read ops (expressions)** — polymorphic where noted:
  - `value of KEY in D` — returns the value bound to `KEY`. **Runtime error if KEY is missing** (parallel to list OOB). Compile error when `KEY`'s static type doesn't match the dict's key type.
  - `D contains KEY` — boolean. Polymorphic with list / unique list / string. **O(1)** for dictionaries (hash lookup).
  - `length of D` — entry count. Polymorphic with list / unique list / string.
  - `D is empty` / `D is not empty` — polymorphic with list / unique list / string.
  - `keys of D` — returns a fresh `unique list of K` (keys are unique by construction). Insertion order preserved.
  - `values of D` — returns a fresh `list of V`. Iteration order matches `keys of D`.
- **Mutation statements**:
  - `change value of KEY in D to VALUE` — insert (if `KEY` is new) or overwrite (if present). Compile error on key/value type mismatch when statically known; runtime error otherwise. Targets a `constant`-bound dict fine (the binding is immutable; the dict it points to is mutable through aliases — same rule as lists).
  - `remove KEY from D` — removes the entry with key `KEY`. **Silent no-op if absent** (matches `remove ITEM from S` for unique lists). Compile error / runtime error on key type mismatch.
  - Neither updates `it`.
- **Iteration**: no special form. Use `repeat with k in keys of D ... end repeat` and `value of k in D` inside.
- **Disambiguation rules** — `value`, `keys`, `values` are NOT reserved words; they remain valid identifiers and struct field names. The parser disambiguates by shape:
  - `value of EXPR1 in EXPR2` → dict lookup (the trailing `in` is the unique signal).
  - `value of EXPR` (no `in`) → ordinary field access on a struct field named `value`.
  - `keys of EXPR` / `values of EXPR` → parse as field access; the compiler lowers to `DICT_KEYS` / `DICT_VALUES` when `EXPR`'s static type is a dictionary, or to struct-field access when it's a struct with that field. Mismatch → compile error.
- **Equality** (`is` / `is not`): structural: equal iff same key and value types, same keys, and equal values per key (recursively). Entry order doesn't matter.
- **Type compatibility**: dictionaries are a distinct kind. `list of T` / `unique list of T` cannot be passed where a dictionary is expected, and vice versa.
- **Reference semantics & aliasing**: identical to lists / unique lists.
- **Iteration during mutation**: undefined.
- **Formatting**: round-trippable with the literal grammar.
  - Empty: `empty dictionary from string to number`.
  - Non-empty: `dictionary "alice" to 30, "bob" to 25` (string keys/values quoted; numbers/booleans bare; nested structs recursively formatted).
- **Static type checker**: arithmetic / comparison / logical / `not` / `if` / `while` / bare-`expect` operands of known dictionary type → compile error (parallel to existing list / unique-list checks).
- **Internal representation**: `ChatterDict = { kind:'dict'; keyType: ChatterType; valueType: ChatterType; items: Map<string, { key: ChatterValue; value: ChatterValue }> }`. Map key is `canonicalKey(userKey)`; the entry stores the original key object so `keys of D` returns the user-facing values, not canonicalized strings.

### Higher-order list operations (v1)
Built-in syntax — not library functions, not first-class. Each "Big Four" form takes an inline expression body where `it` rebinds to the current element (and `accumulator` rebinds inside `reduce`). Lowered by the compiler to existing index-based loops (mirrors `repeat with x in L`); `sort` uses one new bytecode op `SORT_LIST`. Nesting of HOF forms inside one another is **forbidden** in v1 (compile error: `cannot nest higher-order list operations`).

- **`sort NAME [ascending|descending]`** — statement; sorts a `list of number`, `list of string`, or `list of boolean` **in place**. Default direction is ascending. Stable. Booleans order as `false < true`. `NAME` must resolve to a list reference (compile error if it's a dictionary or non-list type). Updates `it` to the sorted list (the same list, not a copy).
- **`sort NAME by KEY [ascending|descending] (then by KEY [ascending|descending])*`** — statement; sorts in place by one or more keys. Each key is an inline expression of `it` evaluated per element; each key carries its own optional direction (defaults to ascending). `KEY` must statically be `number`, `string`, or `boolean` (compile error otherwise; booleans order as `false < true`). Stable. Each key is evaluated **once per element per pass** (decorate-sort-undecorate via a parallel keys list); multi-key sorts lower to N stable single-key passes in reverse order of significance. The source list expression is evaluated once. The continuation `then by` may appear on the same line as the prior clause or on a following line at **same-or-greater indent than the `sort`** (a DEDENT before `then` → compile error `'then by' continuation must be at same or greater indent than 'sort'`). `the result of CALL` works in every key slot. The plain `sort NAME [direction]` form (no `by`) cannot be combined with `then by` (compile error `cannot combine plain 'sort' with 'then by'`). Updates `it` to the sorted list (the same list, not a copy).
- **`map LIST using BODY`** — expression; returns a fresh list whose elements are `BODY` evaluated with `it` bound to each element of `LIST`. `BODY`'s static type must be known at compile time, but may be any type, including collections and optionals (compile error if unknown — runtime element-type inference is deferred to a later iteration).
- **`filter LIST where PREDICATE`** — expression; returns a fresh list of the elements for which `PREDICATE` evaluates to `true`. Result element type = source list's element type. Statically-known non-boolean predicate → compile error (`'filter' predicate requires a boolean, got X`); unknown static type → runtime check via `EXPECT_BOOL_CHECK` (`expect requires a boolean, got X`). When LIST's static type is unknown (e.g. `filter it where ...`), the result list's element type is taken from the source list at runtime via `MAKE_EMPTY_LIST_LIKE` (runtime error if the source value is not a list / unique list).
- **`reduce LIST starting V using BODY`** — expression; folds left. `accumulator` starts as `V`; for each element `BODY` is evaluated with `it` = current element and `accumulator` = running result, then the result of `BODY` becomes the new `accumulator`. Returns the final `accumulator`. `V` must be a number, string, boolean, or struct (compile error if it's a list/dict/etc.). Type-locking: the accumulator local is stored via `STORE_VAR`, so on first store it locks to the type of `V`; subsequent stores from `BODY` re-check (runtime error on mismatch). Empty source list → returns `V` unchanged.

**`it` semantics inside HOF bodies**: `it` is rebound per iteration to the synthesized loop local. The outer-frame `it` is preserved (HOFs do not call `STORE_IT` for the per-iteration value). After the HOF expression evaluates, the surrounding statement's normal `it` semantics apply.

**Function calls inside HOF bodies**: bare-name function calls aren't parsed as plain expressions in Chatter. To call a user function inside a HOF body, use `[the] result of CALL` — but **only when the HOF is used as a statement** (or inside `sort by`, which is already statement-only). The slots that accept `the result of`:
- `filter EXPR where the result of CALL`
- `map EXPR using the result of CALL`
- `reduce EXPR starting the result of CALL using …`
- `reduce EXPR starting V using the result of CALL`
- `sort EXPR by the result of CALL [ascending|descending]`

`the` is optional. The CALL is parsed greedy until the next HOF terminator keyword (`using`, `where`, `starting`, `by`, `ascending`, `descending`) or end-of-line. CALL args may reference `it` and (inside a `reduce` body) `accumulator`. The CALL itself does **not** update `it` per iteration — only the outer HOF statement's final result writes to `it`. Void functions are rejected with `'the result of' requires a typed function, but 'X' is void`. Using `the result of` in **expression-position** HOFs (`constant x is map xs using the result of f it`) is rejected with `'the result of' in a 'map using' slot is only allowed when the HOF is used as a statement` (parallel messages for `filter where`, `reduce starting`, `reduce using`). The source-list slot (`map the result of f where …`) does NOT accept `the result of` — it must be a plain expression.

When the source list's static type is unknown but the HOF body is `the result of CALL`, the body's static type is known from the function's declared return type, so the compile-time element-type check still passes (this is the canonical solution for `read file ...; map it using the result of parse it`).

**Examples**:
```
sort numbers ascending
sort numbers descending
sort points by x of it
constant doubled is map xs using it * 2
constant evens is filter xs where it mod 2 is 0
constant total is reduce xs starting 0 using accumulator + it
constant joined is reduce words starting "" using accumulator & it
```

**`accumulator` keyword**: reserved; only valid inside a `reduce` body. Outside → compile error (`'accumulator' can only be used inside a reduce body`).

**Statement form**: `map`, `filter`, and `reduce` may also be written as bare statements (no surrounding `constant ... is` host). The result is computed and stored into `it`, parallel to a typed function call. This enables chaining:
```
read file "input.txt"
filter it where it is not empty
map it using it & "!"
reduce it starting "" using accumulator & it
say it
```
Statement form goes through the same compile path as the expression form, so all static type checks (predicate must be boolean, `map` body must have a known type, `reduce` start must be scalar/struct, etc.) apply identically. `sort` was already statement-only; nothing changes there.

**Internals**: each HOF form maintains its own per-iteration synthesized local (`_rep_hof_it_N`, `_rep_hof_acc_N`, etc., via `freshName`); the compiler maintains `hofItStack` / `hofAccStack` so `it` and `accumulator` resolve correctly through the static-type analyzer and the codegen path. Nested-HOF detection uses an `inHofBody` flag set by `compileHofLoop`'s body callback (the `staticType` analyzer also threads `it` through `MapExpression`/`FilterExpression`/`ReduceExpression` cases without compiling). The statement form is a distinct AST node (`HofStatement`) wrapping a `MapExpression`/`FilterExpression`/`ReduceExpression`; the compiler emits the wrapped expression then a single `STORE_IT`.


### Compile-time vs runtime checks
- **Compile-time**: call-site arg/param type matching (kind, list/uniqueList element, dict key/value, **and struct name**), return-type matching (scalar and list kind/element), type-locked `variable` changes, mixed-type-literal detection (when all types known), append/prepend/insert/change-item element-type static checks. Inside HOF bodies (`map`/`filter`/`reduce`/`sort by`), `it` carries the source list's element type, so wrong-struct args to functions called via `the result of CALL` are caught statically.
- **Compile-time (operator/control-flow type checks, when operand types are statically known)**:
  - Arithmetic (`+`, `-`, `*`, `/`, `**`, `mod`) — both operands must be `number`. Known non-number → `Type mismatch: arithmetic requires numbers, got X`.
  - Unary minus `-X` — `X` must be `number`.
  - Logical `not X` — `X` must be `boolean`.
  - Logical `and` / `or` — both operands must be `boolean`. Known non-boolean → `Type mismatch: 'and' requires booleans, got X` (likewise `or`).
  - Equality `is` / `is not` — when **both** sides have known static types, they must be compatible (same scalar name, or collections with matching element / key / value types). Otherwise → `Type mismatch: cannot compare X and Y`.
  - Comparison `is less than` / `is at most` / `is greater than` / `is at least` — both operands must be `number`. Known non-number → `Type mismatch: comparison requires numbers, got X`.
  - `if` / `else if` condition — must be `boolean`.
  - `repeat while COND` — `COND` must be `boolean`.
  - `repeat N times` — `N` must be `number`. Literal-negative `N` (a `NumberLiteral` with negative value, or `-NumberLiteral`) → `repeat count cannot be negative, got -K`.
  - `expect PREDICATE` (bare form) — predicate must be `boolean` when statically known.
  - **Pass-through rule**: when an operand's static type is unknown (most commonly `it`, an identifier whose binding type is unknown, a function-call result without a return type, or any expression `staticType` returns `null` for), the compile check is **skipped** and the existing runtime check still applies. No false positives.
  - `&` (string concat) is **never** type-checked statically — it always succeeds at runtime by coercing to string.
- **Runtime**: list OOB (get/set/insert/remove), non-list targets when static type is unknown, wrong-type elements when compile-time type couldn't verify, empty `last item`/`last character`, non-number index, all of the above operator/control-flow checks when at least one operand's static type is unknown.

## Compiler warnings

The compiler emits non-fatal warnings to stderr. Warnings do not prevent execution — the program still runs after warnings are printed.

**What is warned about:**
- `unused constant 'X'` — a `constant` that is never loaded. Applies inside function bodies **and at module top level** (including inside top-level `if` / `repeat` blocks). A top-level binding counts as used if it is loaded anywhere in its module, including inside a function body.
- `unused variable 'X'` — a `variable` that is never loaded (same scope rules as constants). Assigning with `change` / arithmetic sugar does not count as a use.
- `unused parameter 'X'` — a function parameter that is never loaded in the function body.
- `unused loop variable 'X'` — a `repeat with X in …` or `repeat with X from … [down] to …` loop variable that is never loaded in the loop body (in functions or at top level). The loop's own bound check / increment don't count as uses (the compiler emits them via `emit(…, countsAsUse=false)`).
- `unused function 'X'` — a non-exported function that is never called anywhere in the module.
- `unused import 'X'` — a function name brought in via `use … from "…"` that is never called.

**Not warned about:** exported functions, exported constants (`export constant`), `it`, `accumulator`, compiler-generated temps (names starting with `_`), struct formatter functions (names starting with `__`).

**Suppression convention:** any user-chosen name beginning with `_` is silently exempt from all unused warnings (e.g. `_unused`, `_` as a throwaway loop variable). This applies to constants, variables, parameters, loop variables, functions, and imports.

**Silencing:** `chatter --no-warn FILE` suppresses all warning output (the program still compiles and runs identically).

**Output format:** same source-location format as errors but with `warning:` prefix. Sent to stderr; one blank line between warnings. Sorted by line number.

**Testing:** module tests may include a `.warnings` file listing expected warning messages (one per line, just the message without the location caret). If `.warnings` is absent the test does not assert anything about warnings.

## Keyword `takes` / `returns`
`takes` is reserved and introduces the parameter list of a function declaration. `returns` is reserved and introduces the return-type clause (before `is`). Both are "stop keywords" — they cannot be used as a named-argument label or parameter separator label.

## Bytecode instructions
`PUSH_INT`, `PUSH_STR`, `PUSH_BOOL`, `LOAD`, `STORE`, `STORE_VAR`, `DELETE`, `LOAD_IT`, `STORE_IT`,
`ADD`, `SUB`, `MUL`, `DIV`, `POW`,
`EQ`, `NEQ`, `LT`, `LE`, `GT`, `GE`, `NOT`, `AND`, `OR` (legacy eager — no longer emitted by the compiler; retained in the VM for backward compatibility),
`JUMP`, `JUMP_IF_FALSE`,
`JUMP_BOOL_OP { logicalOp, target }` — peek stack top; throw `Type mismatch: '<op>' requires booleans, got X` if not boolean; on short-circuit (false for `'and'`, true for `'or'`) jump to `target` leaving the value on the stack; otherwise pop and fall through. Used by the compiler to emit short-circuit `and`/`or`.
`EXPECT_BOOL_OP { logicalOp }` — peek stack top; throw `Type mismatch: '<op>' requires booleans, got X` if not boolean; stack unchanged. Emitted after the RHS of an `and`/`or` to enforce the runtime boolean check on the side that actually evaluated.
`CALL` (name, argCount), `RETURN`, `SAY`, `SAY_MULTI` (count),
`DROP` — pops and discards stack top; emitted after `CALL` at **void-function call sites** (void fns still emit a trailing `PUSH_INT 0; RETURN` so the stack stays balanced; caller discards it and does NOT update `it`).
`CHECK_TYPE` (expected, context) — peeks the stack top and throws `RuntimeError("Type mismatch: <context> (expected X, got Y)")` when the type doesn't match. Emitted in typed-function `return EXPR` when the expression's static type is unknown.
`ERROR` (message) — throws a RuntimeError with the given message; used by the compiler to emit runtime-check branches (e.g., negative `repeat` count).
`EXPECT` (source) — pops a value; if not boolean, throws "expect requires a boolean, got X"; if false, throws "expect failed: <source>". Used for the bare-form `expect PREDICATE` with no message clause.
`EXPECT_BOOL_CHECK` — peeks the stack top; throws "expect requires a boolean, got X" if not boolean. Stack unchanged. Used as a type guard for the message-form of expect before `JUMP_IF_FALSE` branches on the value.
`EXPECT_FAIL_MULTI { count }` — pops `count` values (order-preserving), formats each with the `say` formatter (shared with `SAY_MULTI`), joins with single spaces, and throws "expect failed: <joined>". Emitted only on the failure branch of `expect PREDICATE, EXPR (, EXPR)*`.
`FAIL_MULTI { count }` — pops `count` values (order-preserving), formats them like `SAY_MULTI` (shared `popAndFormatMulti`), and throws "fail: <joined>". Emitted by `fail EXPR (, EXPR)*`.
`DELETE` — removes a local from the current frame; used to scope loop variables.
`LT` / `LE` / `GT` / `GE` — numeric comparison; RuntimeError on non-numbers.
`STORE_VAR` — type-locked store for mutable `variable` bindings. On first store in a frame it records the value's type (number/string/boolean/`list:<element>`); on subsequent stores (from `change` or the arithmetic sugar) it checks the value's type matches the locked type and throws a RuntimeError if not. Each call frame has its own varTypes map, so recursive calls re-lock per invocation.

### List / string bytecode ops
- `MAKE_LIST { count, elementType: ChatterType|null }` — pops `count` values (order-preserving), pushes a new `ChatterList`. `elementType=null` means infer from the first element; all others must match. Used for nonempty list literals.
- `MAKE_EMPTY_LIST { elementType }` — push a fresh empty list with explicit element type.
- `MAKE_EMPTY_LIST_LIKE` — pop a list or unique list, push a fresh empty plain list with the same element type. Runtime error on non-list operand (`'filter' requires a list, got X`). Used by `filter` when the source list's static element type is unknown.
- `MAKE_UNIQUE_LIST { count, elementType }` — pops `count` values, dedupes preserving insertion order (silent), pushes a new `ChatterUniqueList`. Used for nonempty unique-list literals.
- `MAKE_EMPTY_UNIQUE_LIST { elementType }` — push a fresh empty unique list with explicit element type.
- `UNIQUE_LIST_ADD` — pop value, pop unique list, add the value if not already present (O(1) hashed by canonical key); element-type check.
- `UNIQUE_LIST_REMOVE` — pop value, pop unique list, remove the value if present (linear scan, no-op if absent); element-type check.
- `LIST_GET` — pop index, pop list, push element (1-indexed). Errors: non-list, non-number index, OOB.
- `LIST_SET` — pop value, pop index, pop list, mutate element in place (1-indexed). Element-type check.
- `LENGTH` — pop value, push number. Polymorphic: works on list (items.length) or string (character count). Other types → runtime error.
- `CONTAINS` — pop rhs, pop lhs, push boolean. Polymorphic: lhs string → JS `.includes` (rhs must be string, else runtime error); lhs list → existing element-type check + linear search.
- `CONCAT` — pop b, pop a; coerce each to string (numbers via `String()`, booleans to `"true"`/`"false"`, lists via the same formatter `say` uses); push concatenation. Always succeeds — never a type error.
- `STR_CHAR_AT` — pop index, pop string, push 1-char string. 1-indexed. Errors: non-string, non-number, OOB.
- `STR_SUBSTRING` — pop `to`, pop `from`, pop string, push inclusive substring `s.substring(from-1, to)`. If `from > to` → empty string. Errors: non-string, non-number bounds, `from < 1`, or `to > length`.
- `LIST_APPEND` — pop value, pop list, push/mutate (element-type check).
- `LIST_PREPEND` — pop value, pop list, unshift.
- `LIST_INSERT` — pop value, pop index, pop list, splice-in at 1-indexed position (valid range 1..length+1).
- `LIST_REMOVE` — pop index, pop list, splice-out at 1-indexed position.
- `READ_FILE_LINES` — pop path string, read file (CWD-relative, utf-8), split on `\n` / `\r\n`, strip exactly one trailing newline, push a fresh mutable `list of string`. Empty file → `[]`. Errors: non-string path, any `fs.readFileSync` failure (`could not read file '<path>': <code>`).
- `CHAR_CODE` — pop string, push Unicode code point (number). Errors: non-string, empty, or more than one code point (`code of requires a single character, got "..."`).
- `CHAR_FROM_CODE` — pop number, push one-code-point string via `String.fromCodePoint`. Errors: non-number, non-integer, `< 0` or `> 0x10FFFF`, or in surrogate range `0xD800..0xDFFF`.
- `IS_DIGIT` / `IS_LETTER` / `IS_WHITESPACE` — pop string, push boolean. Ranges are ASCII-only: `0-9`, `A-Za-z`, and `{space, tab, LF, CR}` respectively. Errors: non-string, empty, or multi-code-point (same check as `CHAR_CODE`).
- `IS_EMPTY` — pop string, list, or dictionary, push boolean (`length === 0`). Runtime error on any other type (`Type mismatch: 'is empty' requires a string, list, or dictionary, got X`).
- `MAKE_DICT { count, keyType, valueType }` — pops `2*count` values (k1, v1, k2, v2, ...), pushes a fresh `ChatterDict`. Duplicate keys at construction silently keep the last.
- `MAKE_EMPTY_DICT { keyType, valueType }` — push fresh empty dictionary.
- `DICT_GET` — pop key, pop dict, push value. Errors: non-dict, key type mismatch, key not present.
- `DICT_SET` — pop value, pop key, pop dict, mutate (insert or overwrite). Errors: non-dict, key type mismatch, value type mismatch.
- `DICT_REMOVE` — pop key, pop dict, delete entry (silent if absent). Errors: non-dict, key type mismatch.
- `DICT_KEYS` — pop dict, push fresh `unique list of K` in insertion order.
- `DICT_VALUES` — pop dict, push fresh `list of V` in insertion order.
- `SORT_LIST { byKey: boolean; descending: boolean }` — in-place stable sort. With `byKey=false`, pops a single list (element type must be number, string, or boolean) and sorts it. With `byKey=true`, pops a parallel keys list and an items list; sorts items by the corresponding key (key list element type must be number, string, or boolean). Booleans order as `false < true`. Stability via decorate-sort-undecorate over an indices array; pure values, no side effects, no return value pushed. Errors: non-list operand, unsupported element type.
- `MAKE_MUTABLE_STRUCT { typeName, fieldNames }`, `MUTABLE_STRUCT_GET`, `MUTABLE_STRUCT_WITH`, `MUTABLE_STRUCT_SET` — mutable-struct construction, field read, copy-with-update, and in-place field mutation.
- `PUSH_NONE { element: ChatterType }` — push an absent optional of the given inner type onto the stack.
- `WRAP_OPTIONAL` — pop a value, push `ChatterOptional { present:true, value, element: valueTypeOf(value) }`. Emitted by the compiler at auto-wrap sites (function args, returns, struct fields, list/dict elements).
- `UNWRAP_OPTIONAL` — pop a `ChatterOptional`, push its inner value. Runtime error if absent: `tried to use the value of an absent optional — should have been narrowed`. Emitted when loading a flow-narrowed optional variable.
- `IS_NONE` — pop a `ChatterOptional`, push `true` if absent, `false` if present. Used for `x is none` / `x is not none` comparisons.

`ChatterValue = number | string | boolean | ChatterList | ChatterUniqueList | ChatterStruct | ChatterMutableStruct | ChatterDict | ChatterOptional`, including `ChatterMutableStruct = { kind:'mutableStruct'; typeName; fields }` and `ChatterOptional = { kind:'optional'; present: boolean; value?: ChatterValue; element: ChatterType }`.

### Iteration compilation strategy
`repeat with x in L` is desugared by the compiler into an index-based `while`-style loop:
```
<L>; STORE listTmp
LOAD listTmp; LENGTH; STORE lenTmp
PUSH 1; STORE idxTmp
top:
  LOAD idxTmp; LOAD lenTmp; LE
  JUMP_IF_FALSE end
  LOAD listTmp; LOAD idxTmp; LIST_GET; STORE x
  <body>
  LOAD idxTmp; PUSH 1; ADD; STORE idxTmp
  JUMP top
end:
DELETE x, listTmp, idxTmp, lenTmp
```
(No dedicated `LIST_ITER_*` bytecode. Modifying `L` during iteration is undefined.)

## Testing methodology
**Golden file tests** (`tests/chatter/*.{chatter,expected}`):
- `<name>.expected` = exact stdout OR first line `ERROR: <substring>` for compile/runtime error expectations.
- Runner: `tests/golden.test.ts` auto-discovers all pairs and runs pipeline.
- **Add a new test case = drop two files.** No TS boilerplate.

Existing golden cases:
- `hello_world`, `arithmetic`, `set_bindings`, `functions`, `it_scoping`
- `divide_by_zero`, `duplicate_set`, `integer_overflow`
- `conditionals`, `mixed_logic_no_parens`, `eq_type_mismatch`, `it_after_print`
- `natural_equality`, `natural_else_if`, `end_qualifiers` — showcase new natural syntax
- `removed_double_equals`, `removed_print`, `removed_elif` — error cases for removed syntax
- `repeat_times`, `repeat_range`, `repeat_while`, `repeat_nested`, `repeat_in_function` — positive cases for loops
- `repeat_negative_count`, `repeat_shadowing`, `repeat_loop_var_scoped`, `repeat_while_non_boolean` — loop error cases
- `comparisons`, `comparison_in_logic`, `comparison_with_arithmetic` — natural comparison operators (`is less than`, `is at most`, `is greater than`, `is at least`)
- `comparison_type_mismatch`, `comparison_reserved_word`, `comparison_is_at_typo` — comparison error cases
- `var_basic`, `var_change`, `var_sugar_add`, `var_sugar_subtract`, `var_sugar_multiply`, `var_sugar_divide`, `var_factorial`, `var_mutate_in_if`, `var_mutate_in_loop` — mutable var positive cases (includes iterative factorial)
- `var_type_lock`, `var_redeclare_set`, `var_redeclare_var`, `var_change_set`, `var_change_undeclared`, `var_sugar_on_string` — mutable var error cases
- `takes_zero_arg`, `takes_one_arg`, `takes_multi_arg_distinct_names`, `takes_duplicate_label`, `takes_nested_call` — `takes` form positive cases
- `takes_duplicate_body_name`, `takes_stop_keyword_label`, `takes_paren_form_rejected` — `takes` form error cases
- `returns_void_basic`, `returns_void_it_unchanged`, `returns_typed_basic`, `returns_typed_it_updated`, `returns_typed_if_else_both_return` — return-type positive cases
- `returns_void_cannot_be_value`, `returns_void_with_value`, `returns_typed_missing_return`, `returns_typed_bare_return`, `returns_typed_if_missing_else`, `returns_typed_wrong_type_static`, `returns_typed_wrong_type_runtime` — return-type error cases
- `list_literal_basic`, `list_empty`, `list_append_basic`, `list_prepend_basic`, `list_insert_middle`, `list_insert_append_position`, `list_remove_basic`, `list_change_item`, `list_contains_true`, `list_contains_false`, `list_iteration`, `list_iteration_empty`, `list_mutation_via_alias`, `list_pass_mutable_to_function`, `list_call_widening`, `list_returns_type`, `list_factorial_style` — list positive cases
- `list_wrong_element_type_static`, `list_nested_rejected`, `list_item_oob`, `list_first_last_empty`, `list_insert_oob`, `list_remove_oob`, `list_change_item_wrong_type`, `list_iteration_change_x` — list error cases

## Design decisions made
- Equality type-checking: compile error on mismatch when both static types are known ("Path C"); otherwise runtime error ("Path A").
- **Hybrid paren rule** for `and`/`or` mixing (not standard precedence).
- `print` does NOT update `it` — user wants this for debugging. (`print` was renamed to `say`.)
- `it` is function-scoped (separate per frame).
- `constant` is strictly immutable (constants really).
- No shadowing of bindings visible from an enclosing scope; sibling scopes may reuse names.
- Booleans strict: `if 5` is an error (compile time when the type is known, else runtime), not truthiness.
- `and`/`or` are **short-circuit**: `a and b` skips `b` when `a` is `false`; `a or b` skips `b` when `a` is `true`. Skipping suppresses any runtime errors that `b` would have raised. Static type checks on both operands still fire (e.g., `true and "hello"` is a compile error). Runtime type checks fire on whichever operands actually run (so `true and X` errors when `X` evaluates to a non-boolean; `false and X` does not).

## User preferences
- Prefers explicit over clever (e.g. parens over precedence memorization for mixing).
- Always asks clarifying questions before building; expects ask_user/targeted questions in conversation when specs are ambiguous.
- Iterative: each feature round = spec Q&A → build via sub-agent → verify tests.
- **Always commit after completing work.** Don't wait to be asked.

## Chatter style guide
Conventions for Chatter code (stdlib, examples, tests).
- **Function names are imperative verb phrases**: they start with a verb that says what the function does, e.g. `extract_integers_from`, `clone_unique_list`, `remove_first`.

## Workflow pattern (important)
1. User describes new feature with example `.chatter` file.
2. I ask targeted clarifying questions (one block at a time, wait for answers).
3. When spec is fully clear, I summarize and delegate implementation to a `general-purpose` background agent with a comprehensive prompt.
4. Agent builds + tests; I verify all tests pass afterward.
5. **After completing any work**: (a) compile dist (`npm run build`), (b) commit, (c) push.

## Open items / roadmap

### Explicitly queued
- **Path C**: static type checker. Mostly delivered: `5 is "hello"`, param types, operators, and control-flow conditions are checked at compile time whenever types are statically known. Runtime checks (Path A) remain for unknown types.
- **Fractional numbers**: planned. `number` is currently integer-only (safe range ±(2^53 − 1)).
- **Loop extensions (deferred)**: `repeat until cond`, `by STEP` on `down to` ranges. Base `repeat` loops (times / range / while / with-in / forever), descending ranges (`down to`), the `by STEP` clause on ascending ranges, and early exit (`exit repeat` / `next repeat`) are implemented.
- **Chatter-native test framework**: write tests in Chatter (`assert x is 10`) once assertions exist.
- **Maps**: delivered as `dictionary from K to V` (see "Dictionaries (v1)" above). Values can be any type; equality is structural.
- **Sets**: delivered as `unique list of T` (see "Unique lists (v1)" above).
- **Writing files**: companion to `lines of file` / `read file`. Likely `write LIST to file PATH` and/or `write STRING to file PATH`. Questions for later: overwrite vs append, auto-add trailing newline on line lists, create parent dirs or error?
- **Higher-order list ops via `it`-block sugar**: **delivered (v1)** — see "Higher-order list operations (v1)" above. `sort` / `map` / `filter` / `reduce` are built-in syntax with `it` rebound per iteration (and `accumulator` for reduce); statement form updates `it`; `[the] result of CALL` is accepted in the body slots of statement-form HOFs (and `sort by`). Open follow-ups: multi-statement transformer blocks (probably `using` + indented block + final expression), runtime element-type inference for `map` (so the body's result type doesn't need to be statically known), nested-HOF support (currently rejected at compile time), and lifting the "no expression-position function calls" restriction inside HOF bodies (so `constant x is map xs using f it` becomes natural).
- **Type aliases — `type NAME is TYPEEXPR`**: **delivered (v1)** — see "Type aliases (v1)" above.
- **Optional types / nullable values**: **delivered (v1)** — see "Optionals (v1)" above. Full flow-typing narrowing, auto-wrapping, struct cycle relaxation, `list of optional T`, `dictionary … to optional V`, cross-module optional return/arg types.
- **Mutable structs (Phase 3)**: **delivered (v1)** — see "Mutable structs (v1)" above. Phase 4 follow-up `std:linked_list` is **delivered** as a generic mutable singly-linked-list stdlib module.
- **Multiline function headers — implemented (lexer-level).** A function header may span any number of lines: the lexer enters "soft layout" mode when it emits the `function` keyword and exits when it emits the matching `is`. While in soft mode it suppresses NEWLINE tokens at end-of-line and skips indent stack updates at line starts (parallel to how Python suppresses NEWLINE/INDENT inside parentheses). Continuation lines may sit at any column. Comment lines and blank lines mid-header work for free (already skipped before indent processing). The `function` keyword inside `end function` does not re-enter header mode (checked: previous token must not be `end`). The body's indent is measured from the `function` line as before. `is` keywords inside the body (`constant x is 5`) are not affected because the flag is already false. **Multiline call sites / `make` / collection literals are still single-line — separate roadmap entry.**
- **Multiline conditionals — implemented (lexer-level, v1).** Two complementary mechanisms, both pure-lexer (no parser/compiler/VM changes):
  1. **Leading `and` / `or` continuation.** When a new line's first non-whitespace, non-comment token is the keyword `and` or `or`, the lexer suppresses the preceding NEWLINE and skips INDENT/DEDENT for that line; the token streams in as if inline. Continuation line's column must be **strictly greater** than the indent column of the line it continues, else lexer error: `continuation line starting with '<and|or>' must be indented more than the line it continues at line L, col C`. Only `and` and `or` trigger continuation — not `&`, not arithmetic, not comparisons. Chained continuations (3+ consecutive) work; each compares against the original logical-line indent, not the prior continuation's indent. Comments and blank lines between continuation lines are transparent.
  2. **Parenthesized multiline (Python-style).** Lexer tracks `parenDepth`; while depth > 0, NEWLINE / INDENT / DEDENT are all suppressed. Reuses the same soft-layout path as multiline function headers. Works for any parenthesized expression anywhere (long boolean groups, long arithmetic, etc.). Mismatched parens still surface as the existing parse error.
  Both mechanisms apply uniformly anywhere an expression appears (`if` / `else if` / `repeat while` / `expect` predicates, RHS of `constant` / `variable` / `change` / `return`, function args, etc.) because they're lexer-level only. Short-circuit semantics of `and`/`or` are preserved (no codegen change). Golden tests: `tests/chatter/multiline_cond_{and_chain,or_chain,mixed_paren,while,expect_with_msg_parenwrapped,return,comment_between,blank_between,paren_long_arith,leading_and_no_context,indent_violation,short_circuit_preserved}`. **Still single-line (deferred to a separate roadmap entry):** call sites, `make` literals, `list of` / `dictionary` literals, and trailing-comma continuation (`expect P, \n MSG` — workaround: paren-wrap the predicate).
- **Bug: imported generic functions can't see their home module.** A generic function is monomorphized inside the *importer's* compiler, so its body cannot reference its home module's top-level constants (`Undefined variable`) or non-exported functions (`'the result of' refers to unknown function`). Same-module calls work. Repro: `lib.chatter` with `constant TABLE is list of 7, 8` + `export function f over T takes T v returns number is / return item 1 of TABLE`, then `use f from "lib"` / `f "x"`. Fix: compile the monomorphized body against the defining module's scope (top-level bindings, private functions, structs, aliases). Workaround in `std:priority_queue` (level table stored per-queue). Likely related to the "generic functions cannot call other generic functions" limitation noted in `std:linked_list`.
- **Tail call optimization (TCO).** Currently each `CALL` in `src/vm.ts` pushes a fresh `Frame` and recursively invokes `executeFrame`, so deep tail-recursive Chatter functions blow the **host JS stack** (V8 default ~10k frames) long before any Chatter-level limit. Tail-recursive accumulator-style code (`go n acc` patterns) is unusable; users must rewrite as `repeat while` / `repeat with`. Fix sketch: (1) at compile time, mark `CALL` instructions that are immediately followed by `RETURN` as tail calls (new `TAIL_CALL` op or a flag on `CALL`); be careful that `STORE_IT` *does* get emitted at the call site for typed tail calls — the calling frame is being replaced, so the new frame's eventual `RETURN` value becomes this frame's return value directly. Void tail calls in void functions are also legal (`DROP` becomes a no-op since the frame is replaced). (2) At runtime, instead of pushing a new frame, **reuse the current frame**: replace `instructions`, reset `ip = 0`, swap in fresh `locals` populated from args, clear `varTypes`, reset `it`. (3) Loop on `executeFrame` rather than recursing — turn the per-frame interpreter into a `while (true)` that re-enters the top of the dispatch loop after a tail call. (4) Edge case: tail call to self vs to another function — both fine, both just swap `instructions` + `locals`. (5) Edge case: tail call from inside an `if` / `repeat` — already covered because the analyzer just looks at the next instruction in the linear bytecode, not source structure. (6) Edge case: `the result of CALL` host statements (`return the result of f x`) already lower to `CALL` then `STORE_IT` then `LOAD_IT` then `RETURN` — the `CALL` is *not* immediately followed by `RETURN`, so it wouldn't be marked tail. Either add a peephole that recognises this pattern (CALL → STORE_IT → LOAD_IT → RETURN with no intervening jump targets) and rewrites it to a tail call, or accept that `return the result of f x` doesn't TCO (then `return f x` directly would, except Chatter syntax doesn't allow that because bare-name calls aren't expressions — so the peephole is the only practical answer). (7) Stack debugging: tail-replaced frames lose their call-site location, so a runtime error inside the tail-replaced function wouldn't show the caller in any future stack trace feature. Fine for now (no stack traces yet). Tests would include a known-blowing accumulator factorial / Fibonacci pair (currently throws JS RangeError) and verify they complete; plus a control test that non-tail recursion still works normally.

### Natural follow-ups
- **String operations (tier 3/4 deferred)**: case transforms (`uppercase/lowercase of`), trim, split/join, replace, index-of, starts-with/ends-with. Tiers 1+2 (concat `&`, `length of`, `contains`, `character N of`, `characters A to B of`, `last character of`) are **implemented**.
- **More HyperTalk naturalizations** (if desired): `put X into Y`, word-form arithmetic (`plus`, `times`), `to the power of`. (Function-decl `takes` form and `mod` are implemented; negative literals / unary `-` are implemented.)
- **String escape sequences**: `\"`, `\n` etc.
- **Nested aggregates (`list of list of T`, `list of dictionary …`, `dictionary … to list of T`, etc.)**: **delivered**, with structural equality for lists and dictionaries.

### Quality of life
- Better error messages (line/col + source snippet).
- **Multi-error compilation (Phase 1 — delivered).** When the parser sees a wrong `end X` qualifier (e.g. `end function` where `end if` was expected, where X is any of `function`/`if`/`repeat`/`struct`), it records a `ParseError` diagnostic, treats the token as if it had been the right qualifier, and keeps parsing. At end of `parse()` it surfaces all diagnostics: one → throws that single `ParseError`; multiple → throws an `AggregateChatterError` (new in `src/errors.ts`) that wraps the inner errors. `formatError` recognises the aggregate and renders each inner error with its own source caret, separated by blank lines. The golden-test `ERROR: <substring>` convention still matches the combined message via `.includes`, so existing tests are unaffected; new golden tests live at `tests/chatter/wrong_end_qualifier_{single,multiple,struct}.chatter`. **Phase 2 (general parser sync points + compiler-stage error accumulation) is the natural follow-up but is a much bigger project** — it needs try/catch at statement boundaries, AST repair (`null` / error-sentinel nodes that downstream passes tolerate), per-pass `diagnostics.push()` instead of `throw new CompileError(...)`, cascade suppression (so one parse failure doesn't produce 10 "of course X is undefined" errors), and either a `severity: 'fatal' | 'recoverable'` distinction or a "skip the whole broken statement" simplification. The Phase-1 scaffolding (`AggregateChatterError`, the `diagnostics: ParseError[]` array) is the foundation Phase 2 will build on.
- **Cross-module error reports with source caret.** Currently when a runtime error fires inside an imported module (e.g. `std:string`), `formatError` shows the right filename + line:col but skips the source-line caret because it only has access to the entry file's source. Full fix: thread per-module sources into the formatter (e.g. via a `sources: Map<filename, string>` argument) and render the caret using the appropriate source. The plumbing for `loc.file` already exists.
- **F2 (Rename Symbol) support in `vscode-chatter`.** Today the extension is declarative-only (TextMate grammar + language-configuration). To enable rename:
  - **Phase 1 — single-file local rename (MVP).**
    - Build a `resolveSymbol(source, line, col) → { defLoc, refLocs[], kind, isRenameable, reason? }` API in `src/` (probably new file `src/resolver.ts`). Walks the AST scope tree the same way the compiler does (function body, `repeat with i / x in L` loop body, if/else blocks).
    - Covers: `constant`, `variable`, function parameters, loop variables (`repeat with i`, `repeat with x in L`).
    - Convert `vscode-chatter/` from declarative to a TS extension: `package.json` adds `main: ./out/extension.js`, build script, tsconfig; `src/extension.ts` registers `vscode.languages.registerRenameProvider`.
    - `prepareRename` validates the cursor is on a renameable local; `provideRenameEdits` returns a `WorkspaceEdit` against the current document only.
    - Bundle de compiled parser/resolver — easiest path is to publish `chatter-lang` as a workspace-local npm dep of de extension and re-export the resolver from `dist/`.
    - Validate `newName`: must be a valid IDENT, must not be a reserved keyword (reuse the lexer's KEYWORDS set), must not collide with another binding visible in the same scope.
    - Refuse (with a clear message) for anything outside Phase 1 scope.
  - **Phase 2 — module-scope locals.**
    - Top-level `constant`/`variable` bindings (within one file).
    - Non-exported function declarations (within one file).
    - Same single-file scope, larger surface area.
  - **Phase 3 — workspace-wide rename.**
    - Exported functions: walk every `.chatter` file in the workspace, parse each, follow `use` graphs, and update every `use NAME from "..."` clause + every call site that resolves to the exported function.
    - `use NAME from "..."` import (which in v1 must match the exported name): renaming this is equivalent to renaming the export — handle as one operation that also renames inside the source module.
    - **Hard refusal**: any chain of refs that touches a `std:` module → block rename with "cannot rename names defined in stdlib".
    - File-level renames (`.chatter` filename change → update every `from "..."` string) — usually delivered by VS Code's `onWillRenameFiles` rather dan F2. Sibling work.
  - **Required language plumbing dat doesn't exist yet:**
    - `IdentifierExpression` already carries line/col/length ✓.
    - But binding sites (`ConstantDeclaration.name`, `VarDeclaration.name`, `FunctionParam.name`, repeat-with loop-var, `UseStatement.names[i]` already has `nameLocs[]`, `FunctionDeclaration.name`) need locations on de **name token specifically**, not just de statement. Some have it (UseStatement `nameLocs`), some don't. Audit and add as needed.
    - `CallStatement` / call-expression target name needs a location too (currently only de statement has loc).
  - **Out of scope (later):** semantic highlighting, hover docs, go-to-definition, find-all-references as a standalone command. Once de resolver exists, all of dese fall out almost for free, but treat as separate roadmap items.
- REPL.
  - **Decided so far:**
    - Invoked as `chatter` with no file arg (drops into interactive prompt).
    - Multi-line constructs auto-detected: `function` / `if` / `repeat` / `struct` (and likely multiline `function` headers + `dictionary` / `list` / `make` literals if we ever go multiline) open a continuation; prompt switches to a continuation marker (e.g. `... `) and submits when de matching `end` is seen at depth 0. Single-line statements submit on `Enter`.
    - Auto-echo `it` after every input dat updates it. So `2 + 2` prints `4`, `length of xs` prints de length, `say "hi"` prints just `hi` (because `say` doesn't update `it`), `constant x is 5` prints nothing (constant doesn't update `it`), `f x` (typed function) prints de return value, `f x` (void function) prints nothing.
  - **Open questions:**
    - Bare expressions at de prompt: should de REPL accept `2 + 2` / `length of xs` / `x of p` (currently not legal at top level — only statements are) and treat dem as if dey were `constant it is EXPR` (or equivalently emit `STORE_IT`)? Default leaning: yes, as a REPL-only convenience, since auto-echo is useless without it.
    - State persistence between inputs: assumed yes — constants, variables, function defs, struct defs, and module imports all persist across prompts within de session. Re-binding rules need a decision: does `constant x is 5` at de prompt followed by another `constant x is 6` overwrite (REPL convenience) or error (consistency with file mode)? Same Q for `variable` / `function` / `struct` redefinition.
    - Module imports: should `use ... from "..."` work at de prompt? If yes, paths resolve relative to `process.cwd()` when REPL was started.
    - Special meta-commands: `.exit` / `.quit`, `.help`, `.load FILE` (eval a file in current session), `.clear` (reset session state), `.history`? Or stick to bare prompt only in v1?
    - Error recovery: on compile or runtime error, print and continue (same session, same bindings) — assumed yes.
    - Line editing / history: use Node's built-in `readline` for arrow keys + history? Or stay simple with `process.stdin` line-at-a-time?
    - `it` lifetime: each prompt input runs as a fresh top-level "statement" — `it` from de previous input should still be visible (so `2 + 2` den `it * 10` works). Confirms a session-wide `it`, not per-input.
    - Prompt strings: `> ` for fresh, `... ` for continuation? Customizable?
- More example programs (FizzBuzz, Fibonacci — need loops first).
- **GitHub syntax highlighting for `.chatter` files.** Quick win: `.gitattributes` override like `*.chatter linguist-language=Ruby` (imperfect but instant). Proper path: PR to github-linguist/linguist with a TextMate grammar (the `vscode-chatter/` extension may already have one to reuse); requires ~200 public `.chatter` files to clear the popularity bar.
