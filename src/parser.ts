import { Token, TokenType } from './lexer';
import { ChatterError, SourceLocation, AggregateChatterError } from './errors';
import {
  Program, Statement, Expression,
  SayStatement, ConstantDeclaration, FunctionDeclaration, FunctionParam,
  CallStatement, ReturnStatement,
  BinaryExpression, UnaryExpression, IdentifierExpression,
  NumberLiteral, StringLiteral, BooleanLiteral, ItExpression,
  IfStatement, IfBranch, RepeatStatement,
  VarDeclaration, ChangeStatement, ChangeItemStatement, ChangeFieldStatement, CompoundAssignStatement,
  ListLiteral, ItemAccessExpression, LastItemExpression,
  LengthExpression, AppendStatement, PrependStatement, InsertStatement,
  RemoveItemStatement, RemoveValueStatement, UniqueListLiteral,
  DictionaryLiteral, DictGetExpression, DictSetStatement,
  TypeAnnotation, ScalarTypeName,
  CharacterAccessExpression, LastCharacterExpression,
  SubstringExpression,
  ListSliceExpression,
  EndIndexSentinel,
  ReadFileLinesExpression, ReadFileStatement,
  ExpectStatement, FailStatement, UseStatement,
  ExitRepeatStatement, NextRepeatStatement,
  StructDeclaration, StructField,
  TypeAliasDeclaration,
  MakeStructExpression, FieldAccessExpression, StructWithExpression,
  SortStatement, SortKey, MapExpression, FilterExpression, ReduceExpression, HofStatement,
} from './ast';

function locOfToken(t: Token): SourceLocation {
  return { line: t.line, col: t.col, length: Math.max(1, t.value.length), file: t.file };
}

export class ParseError extends ChatterError {
  constructor(message: string, public token: Token) {
    super(message, locOfToken(token));
    this.name = 'ParseError';
  }
}

// Keywords that may NOT be used as a named-argument label in a call statement
// OR as a parameter separator label / body name in a function declaration.
// These start new statements or form expression operators.
const CALLABLE_KEYWORD_NAMES = new Set(['append', 'prepend']);

const NAMED_ARG_STOP_KEYWORDS = new Set([
  'and', 'or', 'not', 'if', 'else', 'end',
  'true', 'false', 'is', 'say', 'constant', 'function', 'takes', 'returns', 'return',
  'repeat', 'while',
  'less', 'greater', 'at',
  'variable', 'change', 'add', 'subtract', 'multiply', 'divide', 'mod',
  'list', 'of', 'empty', 'dictionary',
  'item', 'contains',
  'append', 'prepend', 'insert', 'remove',
  'character', 'characters',
  'items',
  'expect', 'fail',
  'use', 'export',
  'struct', 'make',
  'sort', 'map', 'filter', 'reduce',
  'using', 'where', 'starting', 'ascending', 'descending', 'accumulator',
  'none',
]);

// Keywords that legally begin an expression (see parsePrimary / parseLogicalNot).
// (Contextual words such as `length`, `last`, `unique`, `lines` lex as IDENT
// and are therefore covered by the IDENT case.)
const EXPRESSION_START_KEYWORDS = new Set([
  'true', 'false',
  'not',
  'item',
  'character', 'characters',
  'items',
  'empty',
  'list',
  'dictionary',
  'make',
  'map', 'filter', 'reduce',
  'accumulator',
  'none',
]);

// True when `t` is the contextual (non-reserved) word `value`. These words
// lex as IDENT; the parser recognises them by shape.
function isWord(t: Token | undefined, value: string): boolean {
  return t !== undefined && t.type === 'IDENT' && t.value === value;
}

function isKw(t: Token | undefined, value: string): boolean {
  return t !== undefined && t.type === 'KEYWORD' && t.value === value;
}

function canStartExpression(tok: Token): boolean {
  if (tok.type === 'NUMBER' || tok.type === 'STRING' || tok.type === 'IDENT' || tok.type === 'LPAREN') {
    return true;
  }
  if (tok.type === 'OP' && tok.value === '-') return true;
  if (tok.type === 'KEYWORD' && EXPRESSION_START_KEYWORDS.has(tok.value)) return true;
  return false;
}

export function parse(tokens: Token[], source?: string): Program {
  let pos = 0;
  let indexSlotDepth = 0;
  const sourceLines: string[] | null = source !== undefined ? source.split('\n') : null;

  // Phase-1 error recovery: a small set of recoverable parse errors are
  // collected here rather than thrown immediately, then surfaced together at
  // the end. Currently only "wrong `end` qualifier" recovers; everything else
  // still throws.
  const diagnostics: ParseError[] = [];
  const END_QUALIFIERS = new Set(['function', 'if', 'repeat', 'struct']);

  // After consuming `end`, expect a specific qualifier keyword. If the qualifier
  // is wrong but is still a valid `end X` form (e.g. `end function` where we
  // wanted `end if`), record a diagnostic, advance, and let parsing continue
  // as if the right keyword had been written. Other mismatches still throw.
  function expectEndQualifier(expected: 'function' | 'if' | 'repeat' | 'struct'): void {
    const tok = peek();
    if (tok.type === 'KEYWORD' && tok.value === expected) {
      advance();
      return;
    }
    if (tok.type === 'KEYWORD' && END_QUALIFIERS.has(tok.value)) {
      diagnostics.push(new ParseError(
        `expected 'end ${expected}', got 'end ${tok.value}'`,
        tok,
      ));
      advance();
      return;
    }
    // Not a recognized end-qualifier — fall back to the usual strict consume,
    // which throws.
    consume('KEYWORD', expected);
  }

  function tokenEndCol(t: Token): number {
    if (t.type === 'STRING') return t.col + t.value.length + 2;
    return t.col + t.value.length;
  }

  function peek(): Token {
    return tokens[pos];
  }

  function advance(): Token {
    return tokens[pos++];
  }

  function consume(type: TokenType, value?: string): Token {
    const tok = peek();
    if (tok.type !== type) {
      throw new ParseError(
        `Expected ${type}${value ? ` '${value}'` : ''} but got ${tok.type} '${tok.value}'`,
        tok,
      );
    }
    if (value !== undefined && tok.value !== value) {
      throw new ParseError(
        `Expected '${value}' but got '${tok.value}'`,
        tok,
      );
    }
    return advance();
  }

  // Consume a contextual (non-reserved) word, which lexes as IDENT.
  function consumeWord(value: string): Token {
    const tok = peek();
    if (!isWord(tok, value)) {
      throw new ParseError(`Expected '${value}' but got '${tok.value}'`, tok);
    }
    return advance();
  }

  // In a `make X with F V, ...` / `E with F V, ...` chain, is the token at
  // `p` (just after a comma) the next field name? Words that begin a
  // contextual expression form (`unique list`, `last item`) end the chain,
  // matching how the reserved expression-start keywords behave.
  function isFieldNameAfterComma(p: number): boolean {
    const t = tokens[p];
    if (t?.type === 'IDENT') {
      const t1 = tokens[p + 1];
      if (t.value === 'unique' && isKw(t1, 'list')) return false;
      if (t.value === 'last' && (isKw(t1, 'item') || isKw(t1, 'character'))) return false;
      return true;
    }
    return t?.type === 'KEYWORD' && !EXPRESSION_START_KEYWORDS.has(t.value);
  }

  function consumeCallableName(): Token {
    const tok = peek();
    if (tok.type === 'IDENT' || (tok.type === 'KEYWORD' && CALLABLE_KEYWORD_NAMES.has(tok.value))) {
      return advance();
    }
    throw new ParseError(`Expected function name, got ${tok.type} '${tok.value}'`, tok);
  }

  function parseKeywordMutationOrCall(parseMutation: () => Statement): Statement {
    const start = pos;
    try {
      return parseMutation();
    } catch (e) {
      if (!(e instanceof ParseError)) throw e;
      pos = start;
      return parseCallStatement();
    }
  }

  function consumeNewline(): void {
    consume('NEWLINE');
  }

  let functionBodyDepth = 0;

  function parseProgram(): Program {
    const body: Statement[] = [];
    let seenNonUse = false;
    while (peek().type !== 'EOF') {
      if (peek().type === 'NEWLINE') { advance(); continue; }
      const tok = peek();
      const isUse = tok.type === 'KEYWORD' && tok.value === 'use';
      if (isUse && seenNonUse) {
        throw new ParseError(
          `'use' statements must appear before any other statement`,
          tok,
        );
      }
      const stmt = parseStatement();
      if (stmt.type !== 'UseStatement') seenNonUse = true;
      body.push(stmt);
    }
    return { type: 'Program', body };
  }

  // True when the token `offset` places ahead of the current one is the
  // `optional` keyword — used to tell `is empty` (predicate) apart from
  // `is empty optional T` (comparison with a typed none).
  function nextIsOptional(offset: number): boolean {
    const t = tokens[pos + offset];
    return isWord(t, 'optional');
  }

  function withLoc<T extends object>(node: T, tok: Token): T {
    (node as any).line = tok.line;
    (node as any).col = tok.col;
    (node as any).length = Math.max(1, tok.value.length);
    (node as any).file = tok.file;
    return node;
  }

  function parseStatement(): Statement {
    const startTok = peek();
    const stmt = parseStatementInner();
    if ((stmt as any).line === undefined) withLoc(stmt, startTok);
    return stmt;
  }

  function parseStatementInner(): Statement {
    const tok = peek();
    if (tok.type === 'KEYWORD') {
      switch (tok.value) {
        case 'say':      return parseSayStatement();
        case 'constant': return parseConstantStatement();
        case 'variable': return parseVarDeclaration();
        case 'change':   return parseChangeStatement();
        case 'add':      return parseAddStatement();
        case 'subtract': return parseSubtractStatement();
        case 'multiply': return parseMultiplyStatement();
        case 'divide':   return parseDivideStatement();
        case 'function': return parseFunctionDeclaration(false);
        case 'export':   return parseExportStatement();
        case 'struct':   return parseStructDeclaration(false, false);
        case 'use':      return parseUseStatement();
        case 'return':   return parseReturnStatement();
        case 'if':       return parseIfStatement();
        case 'repeat':   return parseRepeatStatement();
        case 'append':
          return parseKeywordMutationOrCall(parseAppendStatement);
        case 'prepend':
          return parseKeywordMutationOrCall(parsePrependStatement);
        case 'insert':   return parseInsertStatement();
        case 'remove':   return parseRemoveStatement();
        case 'expect':   return parseExpectStatement();
        case 'fail':     return parseFailStatement();
        case 'sort':     return parseSortStatement();
        case 'map':
        case 'filter':
        case 'reduce':   return parseHofStatement();
        default:
          throw new ParseError(`Unexpected keyword '${tok.value}'`, tok);
      }
    }
    if (tok.type === 'IDENT') {
      // Contextual statement-starting words (not reserved; otherwise a call).
      const t1 = tokens[pos + 1];
      const t2 = tokens[pos + 2];
      switch (tok.value) {
        case 'mutable':
          if (isKw(t1, 'struct')) return parseStructDeclaration(false, true);
          break;
        case 'type':
          if (t1?.type === 'IDENT' && isKw(t2, 'is')) return parseTypeAliasDeclaration(false);
          break;
        case 'read':
          if (isWord(t1, 'file') && t2 !== undefined && canStartExpression(t2)) return parseReadFileStatement();
          break;
        case 'exit':
          if (isKw(t1, 'repeat')) return parseExitRepeatStatement();
          break;
        case 'next':
          if (isKw(t1, 'repeat')) return parseNextRepeatStatement();
          break;
      }
      return parseCallStatement();
    }
    throw new ParseError(
      `Expected statement, got ${tok.type} '${tok.value}'`,
      tok,
    );
  }

  function parseSayStatement(): SayStatement {
    consume('KEYWORD', 'say');
    if (peek().type === 'NEWLINE' || peek().type === 'EOF') {
      throw new ParseError('say requires at least one expression', peek());
    }
    const expressions: Expression[] = [parseExpression()];
    while (peek().type === 'COMMA') {
      consume('COMMA');
      if (peek().type === 'NEWLINE' || peek().type === 'EOF') {
        throw new ParseError(
          "Expected expression after ',' in say statement",
          peek(),
        );
      }
      expressions.push(parseExpression());
    }
    consumeNewline();
    return { type: 'SayStatement', expressions };
  }

  function parseExpectStatement(): ExpectStatement {
    consume('KEYWORD', 'expect');
    const startTok = peek();
    let expression = parseExpression();

    // Optional `to be ...` / `to not be ...` sugar that builds the same AST
    // as the `is`-form. `be` is NOT a reserved keyword; parsed contextually
    // after `to` (or after `to not`).
    if (peek().type === 'KEYWORD' && peek().value === 'to') {
      const t1 = tokens[pos + 1];
      const t2 = tokens[pos + 2];
      if (t1?.type === 'IDENT' && t1.value === 'contain') {
        // `to contain Y` → `left contains Y`
        advance(); // consume `to`
        advance(); // consume `contain`
        const right = parseConcat();
        expression = { type: 'BinaryExpression', operator: 'contains', left: expression, right } as BinaryExpression;
      } else if (t1?.type === 'KEYWORD' && t1.value === 'not'
          && t2?.type === 'IDENT' && t2.value === 'contain') {
        // `to not contain Y` → `not (left contains Y)`
        advance(); // consume `to`
        advance(); // consume `not`
        advance(); // consume `contain`
        const right = parseConcat();
        const contains = { type: 'BinaryExpression', operator: 'contains', left: expression, right } as BinaryExpression;
        expression = { type: 'UnaryExpression', operator: 'not', operand: contains } as UnaryExpression;
      } else if (t1?.type === 'IDENT' && t1.value === 'be') {
        advance(); // consume `to`
        advance(); // consume `be`
        expression = parseToBeTail(expression, /*negated*/ false);
      } else if (t1?.type === 'KEYWORD' && t1.value === 'not'
          && t2?.type === 'IDENT' && t2.value === 'be') {
        advance(); // consume `to`
        advance(); // consume `not`
        advance(); // consume `be`
        // `to not be empty` → `not (left is empty)`
        if (peek().type === 'KEYWORD' && peek().value === 'empty' && !nextIsOptional(1)) {
          advance();
          const empty = { type: 'IsEmptyExpression', target: expression } as any;
          expression = { type: 'UnaryExpression', operator: 'not', operand: empty } as UnaryExpression;
        } else {
          // `to not be Y` → `left != right`
          const right = parseConcat();
          expression = { type: 'BinaryExpression', operator: '!=', left: expression, right } as BinaryExpression;
        }
      }
    }

    const endTok = tokens[pos - 1];
    let snippet: string;
    if (sourceLines && startTok.line === endTok.line && startTok.line >= 1 && startTok.line <= sourceLines.length) {
      const line = sourceLines[startTok.line - 1];
      snippet = line.substring(startTok.col, tokenEndCol(endTok));
    } else {
      const parts: string[] = [];
      for (let i = tokens.indexOf(startTok); i < pos; i++) {
        const t = tokens[i];
        if (t.type === 'NEWLINE' || t.type === 'INDENT' || t.type === 'DEDENT' || t.type === 'EOF') continue;
        parts.push(t.type === 'STRING' ? `"${t.value}"` : t.value);
      }
      snippet = parts.join(' ');
    }

    // Optional `, EXPR (, EXPR)*` trailing message items (parallel to `say`).
    const messages: Expression[] = [];
    while (peek().type === 'COMMA') {
      consume('COMMA');
      if (peek().type === 'NEWLINE' || peek().type === 'EOF') {
        throw new ParseError(
          "Expected expression after ',' in expect statement",
          peek(),
        );
      }
      messages.push(parseExpression());
    }

    consumeNewline();
    return { type: 'ExpectStatement', expression, source: snippet, messages };
  }

  function parseFailStatement(): FailStatement {
    consume('KEYWORD', 'fail');
    if (peek().type === 'NEWLINE' || peek().type === 'EOF') {
      throw new ParseError('fail requires a message expression', peek());
    }
    // `fail EXPR (, EXPR)*` — items formatted like `say` (parallel to `say`).
    const messages: Expression[] = [parseExpression()];
    while (peek().type === 'COMMA') {
      consume('COMMA');
      if (peek().type === 'NEWLINE' || peek().type === 'EOF') {
        throw new ParseError(
          "Expected expression after ',' in fail statement",
          peek(),
        );
      }
      messages.push(parseExpression());
    }
    consumeNewline();
    return { type: 'FailStatement', messages };
  }

  // Parse the tail after `to be`, returning a comparison/char-class AST node
  // against `left`. Supports:
  //   to be Y                         (==)
  //   to not be Y                     (!=)   -- note: `not` appears before `be`
  //   to be less than Y               (<)
  //   to be greater than Y            (>)
  //   to be at least Y                (>=)
  //   to be at most Y                 (<=)
  //   to be a digit / a letter
  //   to be whitespace
  //
  // Called with the `to` and `be` already consumed (for the positive forms).
  // The `to not be` form is handled here too, re-routed before consuming `be`.
  function parseToBeTail(left: Expression, _negated: boolean): Expression {
    // `to be empty` — emptiness predicate (polymorphic over strings and lists).
    {
      const n0 = peek();
      if (n0.type === 'KEYWORD' && n0.value === 'empty' && !nextIsOptional(1)) {
        advance();
        return { type: 'IsEmptyExpression', target: left } as any;
      }
    }
    // Char-class predicates: `a digit`, `a letter`, `whitespace`
    {
      const n0 = peek();
      const n1 = tokens[pos + 1];
      if (n0.type === 'IDENT' && n0.value === 'a'
          && n1?.type === 'IDENT' && (n1.value === 'digit' || n1.value === 'letter')) {
        advance(); advance();
        const klass = n1.value as 'digit' | 'letter';
        return { type: 'IsCharClassExpression', target: left, charClass: klass } as any;
      }
      if (n0.type === 'IDENT' && n0.value === 'whitespace') {
        advance();
        return { type: 'IsCharClassExpression', target: left, charClass: 'whitespace' } as any;
      }
    }

    // Comparison modifiers (parallel to the `is`-form handling in parseEquality).
    let op: '==' | '!=' | '<' | '<=' | '>' | '>=' = '==';
    const next = peek();
    if (next.type === 'KEYWORD' && next.value === 'less') {
      advance();
      consumeWord('than');
      op = '<';
    } else if (next.type === 'KEYWORD' && next.value === 'greater') {
      advance();
      consumeWord('than');
      op = '>';
    } else if (next.type === 'KEYWORD' && next.value === 'at') {
      advance();
      const after = peek();
      if (isWord(after, 'least')) {
        advance();
        op = '>=';
      } else if (isWord(after, 'most')) {
        advance();
        op = '<=';
      } else {
        throw new ParseError(
          `Expected 'least' or 'most' after 'to be at', got ${after.type} '${after.value}'`,
          after,
        );
      }
    }
    const right = parseConcat();
    return { type: 'BinaryExpression', operator: op, left, right } as BinaryExpression;
  }

  // Cosmetic `the` at the start of a statement's slot target:
  // `change the X of p to …`, `change the item 2 of xs to …`,
  // `add 1 to the X of p`, `remove the item 1 from xs`, … Only skipped when
  // what follows is `item …` or `WORD of …`, so a variable literally named
  // `the` (`change the to 5`) still works.
  function consumeOptionalTheBeforeTarget(): void {
    const t0 = tokens[pos];
    if (!(t0?.type === 'IDENT' && t0.value === 'the')) return;
    const t1 = tokens[pos + 1];
    const t2 = tokens[pos + 2];
    if (t1?.type === 'KEYWORD' && t1.value === 'item') { advance(); return; }
    if ((t1?.type === 'IDENT' || t1?.type === 'KEYWORD')
        && t2?.type === 'KEYWORD' && t2.value === 'of') {
      advance();
    }
  }

  function consumeOptionalTheBeforeNoun(): void {
    // Cosmetic article `the` accepted in front of any noun-phrase form
    // (length/item/last/character/characters/lines of …, code of …,
    // FIELDNAME of struct, result of f arg). `the` is contextual, not a
    // reserved keyword: `set the to 5` still works.
    const t0 = tokens[pos];
    if (!(t0?.type === 'IDENT' && t0.value === 'the')) return;
    const t1 = tokens[pos + 1];
    if (!t1) return;
    if (t1.type === 'KEYWORD' && (
      t1.value === 'item' ||
      t1.value === 'character' ||
      t1.value === 'characters' ||
      t1.value === 'items'
    )) {
      advance();
      return;
    }
    // Contextual noun words: `the length of`, `the lines of file`,
    // `the last item of`, `the last character of` (also inside index slots).
    const t2c = tokens[pos + 2];
    if ((isWord(t1, 'length') || isWord(t1, 'lines')) && isKw(t2c, 'of')) {
      advance();
      return;
    }
    if (isWord(t1, 'last') && (isKw(t2c, 'item') || isKw(t2c, 'character'))) {
      advance();
      return;
    }
    // IDENT-followed-by-`of`: `code of EXPR`, `FIELD of EXPR` (struct),
    // and `result of f ...` in precall positions. Disabled inside an
    // index slot to mirror the existing field-access guard.
    const t2 = tokens[pos + 2];
    if (
      indexSlotDepth === 0 &&
      t1.type === 'IDENT' &&
      t2?.type === 'KEYWORD' && t2.value === 'of'
    ) {
      advance();
      return;
    }
  }

  function tryConsumeTheResultOf(consumeTerminator: boolean = true): CallStatement | null {
    // Accepts either `the result of f ...` or `result of f ...`.
    let p = pos;
    if (tokens[p]?.type === 'IDENT' && tokens[p]?.value === 'the') p++;
    if (
      tokens[p]?.type === 'IDENT' && tokens[p]?.value === 'result' &&
      tokens[p + 1]?.type === 'KEYWORD' && tokens[p + 1]?.value === 'of'
    ) {
      pos = p + 2;
      return parseCallStatement(consumeTerminator);
    }
    return null;
  }

  // Reject `[the] result of` in HOF slots when the HOF is used in expression
  // position (only statement-form HOFs and `sort` allow it).
  function rejectResultOfHere(slotKind: string): void {
    let p = pos;
    if (tokens[p]?.type === 'IDENT' && tokens[p]?.value === 'the') p++;
    if (
      tokens[p]?.type === 'IDENT' && tokens[p]?.value === 'result' &&
      tokens[p + 1]?.type === 'KEYWORD' && tokens[p + 1]?.value === 'of'
    ) {
      throw new ParseError(
        `'the result of' in a ${slotKind} slot is only allowed when the HOF is used as a statement`,
        peek(),
      );
    }
  }

  // Parse a HOF body/predicate/start slot. When `allowResultOf` is true, a
  // leading `[the] result of CALL` is consumed as a CallStatement (which is a
  // valid Expression). Otherwise, a fresh expression is parsed and the
  // result-of token sequence is explicitly rejected for clarity.
  function parseHofSlot(allowResultOf: boolean, slotKind: string): Expression {
    if (allowResultOf) {
      const call = tryConsumeTheResultOf(false);
      if (call) return call;
    } else {
      rejectResultOfHere(slotKind);
    }
    return parseExpression();
  }

  function parseMapTail(opTok: Token, allowResultOf: boolean): MapExpression {
    const list = parseExpression();
    if (!(peek().type === 'KEYWORD' && peek().value === 'using')) {
      throw new ParseError(`Expected 'using' after 'map EXPR'`, peek());
    }
    advance();
    const body = parseHofSlot(allowResultOf, "'map using'");
    const node: MapExpression = { type: 'MapExpression', list, body };
    withLoc(node, opTok);
    return node;
  }

  function parseFilterTail(opTok: Token, allowResultOf: boolean): FilterExpression {
    const list = parseExpression();
    if (!(peek().type === 'KEYWORD' && peek().value === 'where')) {
      throw new ParseError(`Expected 'where' after 'filter EXPR'`, peek());
    }
    advance();
    const predicate = parseHofSlot(allowResultOf, "'filter where'");
    const node: FilterExpression = { type: 'FilterExpression', list, predicate };
    withLoc(node, opTok);
    return node;
  }

  function parseReduceTail(opTok: Token, allowResultOf: boolean): ReduceExpression {
    const list = parseExpression();
    if (!(peek().type === 'KEYWORD' && peek().value === 'starting')) {
      throw new ParseError(`Expected 'starting' after 'reduce EXPR'`, peek());
    }
    advance();
    const start = parseHofSlot(allowResultOf, "'reduce starting'");
    if (!(peek().type === 'KEYWORD' && peek().value === 'using')) {
      throw new ParseError(`Expected 'using' after 'reduce EXPR starting V'`, peek());
    }
    advance();
    const body = parseHofSlot(allowResultOf, "'reduce using'");
    const node: ReduceExpression = { type: 'ReduceExpression', list, start, body };
    withLoc(node, opTok);
    return node;
  }

  // Parses the collection operand of a mutation statement (`append V to TARGET`,
  // `change item N of TARGET to V`, ...). TARGET is any primary expression —
  // a bare name, `item N of L`, `FIELD of S`, `value of K in D`, a
  // parenthesised expression, ... — evaluated to a reference at runtime.
  // Also captures the target's source text for error messages.
  function parseMutationTarget(): { target: Expression; targetText: string } {
    const startTok = peek();
    const target = parsePrimary();
    const endTok = tokens[pos - 1];
    let targetText: string;
    if (sourceLines && startTok.line === endTok.line && startTok.line >= 1 && startTok.line <= sourceLines.length) {
      targetText = sourceLines[startTok.line - 1].substring(startTok.col, tokenEndCol(endTok));
    } else {
      const parts: string[] = [];
      for (let i = tokens.indexOf(startTok); i < pos; i++) {
        const t = tokens[i];
        if (t.type === 'NEWLINE' || t.type === 'INDENT' || t.type === 'DEDENT' || t.type === 'EOF') continue;
        parts.push(t.type === 'STRING' ? `"${t.value}"` : t.value);
      }
      targetText = parts.join(' ');
    }
    return { target, targetText };
  }

  // Wraps an already-parsed expression as a mutation target (used when the
  // parser had to consume the expression before knowing it was one).
  function asMutationTarget(target: Expression, startTok: Token): { target: Expression; targetText: string } {
    const endTok = tokens[pos - 1];
    if (sourceLines && startTok.line === endTok.line && startTok.line >= 1 && startTok.line <= sourceLines.length) {
      return { target, targetText: sourceLines[startTok.line - 1].substring(startTok.col, tokenEndCol(endTok)) };
    }
    return { target, targetText: target.type === 'IdentifierExpression' ? target.name : '<expression>' };
  }

  function parseConstantStatement(): ConstantDeclaration {
    consume('KEYWORD', 'constant');
    const nameTok = consume('IDENT');
    consume('KEYWORD', 'is');
    const precall = tryConsumeTheResultOf();
    if (precall) {
      const itExpr: Expression = { type: 'ItExpression' };
      return { type: 'ConstantDeclaration', name: nameTok.value, value: itExpr, precall };
    }
    const value = parseExpression();
    consumeNewline();
    return { type: 'ConstantDeclaration', name: nameTok.value, value };
  }

  function parseVarDeclaration(): VarDeclaration {
    consume('KEYWORD', 'variable');
    const nameTok = consume('IDENT');
    consume('KEYWORD', 'is');
    const precall = tryConsumeTheResultOf();
    if (precall) {
      const itExpr: Expression = { type: 'ItExpression' };
      return { type: 'VarDeclaration', name: nameTok.value, value: itExpr, precall };
    }
    const value = parseExpression();
    consumeNewline();
    return { type: 'VarDeclaration', name: nameTok.value, value };
  }

  function parseChangeStatement(): ChangeStatement | ChangeItemStatement | ChangeFieldStatement | DictSetStatement {
    consume('KEYWORD', 'change');
    consumeOptionalTheBeforeTarget();
    // `change item EXPR of TARGET to EXPR` — list element assignment
    if (peek().type === 'KEYWORD' && peek().value === 'item') {
      advance(); // item
      indexSlotDepth++;
      let index: Expression;
      try { index = parseExpression(); } finally { indexSlotDepth--; }
      consume('KEYWORD', 'of');
      const t = parseMutationTarget();
      consume('KEYWORD', 'to');
      const value = parseExpression();
      consumeNewline();
      return { type: 'ChangeItemStatement', ...t, index, value };
    }
    // `change value of EXPR in TARGET to EXPR` — dictionary insert/overwrite.
    // `change value of TARGET to EXPR` — mutable struct field named `value`.
    if (peek().type === 'IDENT' && peek().value === 'value'
        && tokens[pos + 1]?.type === 'KEYWORD' && tokens[pos + 1]?.value === 'of') {
      advance(); // value
      advance(); // of
      const keyStart = peek();
      const key = parsePrimary();
      if (peek().type === 'KEYWORD' && peek().value === 'in') {
        advance(); // in
        const t = parseMutationTarget();
        consume('KEYWORD', 'to');
        const value = parseExpression();
        consumeNewline();
        return { type: 'DictSetStatement', ...t, key, value };
      }
      const t = asMutationTarget(key, keyStart);
      consume('KEYWORD', 'to');
      const value = parseExpression();
      consumeNewline();
      return { type: 'ChangeFieldStatement', ...t, fieldName: 'value', value };
    }
    // `change FIELD of TARGET to EXPR` — mutable struct field assignment.
    if ((peek().type === 'IDENT' || peek().type === 'KEYWORD')
        && tokens[pos + 1]?.type === 'KEYWORD' && tokens[pos + 1]?.value === 'of') {
      const fieldTok = advance();
      advance(); // of
      const t = parseMutationTarget();
      consume('KEYWORD', 'to');
      const value = parseExpression();
      consumeNewline();
      return { type: 'ChangeFieldStatement', ...t, fieldName: fieldTok.value, value };
    }
    const nameTok = consume('IDENT');
    consume('KEYWORD', 'to');
    const precall = tryConsumeTheResultOf();
    if (precall) {
      const itExpr: Expression = { type: 'ItExpression' };
      return { type: 'ChangeStatement', name: nameTok.value, value: itExpr, precall };
    }
    const value = parseExpression();
    consumeNewline();
    return { type: 'ChangeStatement', name: nameTok.value, value };
  }

  // Parses a compound-assign target: bare IDENT, `item EXPR of IDENT`, or `value of EXPR in IDENT`.
  // Caller has already consumed any leading word (e.g. `to` / `from`) preceding this target slot.
  function parseCompoundAssignTarget(): import('./ast').CompoundAssignTarget {
    consumeOptionalTheBeforeTarget();
    if (peek().type === 'KEYWORD' && peek().value === 'item') {
      advance(); // item
      indexSlotDepth++;
      let index: Expression;
      try { index = parseExpression(); } finally { indexSlotDepth--; }
      consume('KEYWORD', 'of');
      return { kind: 'listItem', ...parseMutationTarget(), index };
    }
    if (peek().type === 'IDENT' && peek().value === 'value'
        && tokens[pos + 1]?.type === 'KEYWORD' && tokens[pos + 1]?.value === 'of') {
      advance(); // value
      advance(); // of
      const keyStart = peek();
      const key = parsePrimary();
      if (peek().type === 'KEYWORD' && peek().value === 'in') {
        advance(); // in
        return { kind: 'dictValue', ...parseMutationTarget(), key };
      }
      return { kind: 'field', ...asMutationTarget(key, keyStart), fieldName: 'value' };
    }
    if ((peek().type === 'IDENT' || peek().type === 'KEYWORD')
        && peek().value !== 'item'
        && tokens[pos + 1]?.type === 'KEYWORD' && tokens[pos + 1]?.value === 'of') {
      const fieldTok = advance();
      advance(); // of
      return { kind: 'field', ...parseMutationTarget(), fieldName: fieldTok.value };
    }
    const nameTok = consume('IDENT');
    return { kind: 'name', name: nameTok.value };
  }

  function parseAddStatement(): CompoundAssignStatement {
    consume('KEYWORD', 'add');
    const value = parseExpression();
    consume('KEYWORD', 'to');
    const target = parseCompoundAssignTarget();
    consumeNewline();
    return { type: 'CompoundAssignStatement', op: 'add', target, value };
  }

  function parseSubtractStatement(): CompoundAssignStatement {
    consume('KEYWORD', 'subtract');
    const value = parseExpression();
    consume('KEYWORD', 'from');
    const target = parseCompoundAssignTarget();
    consumeNewline();
    return { type: 'CompoundAssignStatement', op: 'subtract', target, value };
  }

  function parseMultiplyStatement(): CompoundAssignStatement {
    consume('KEYWORD', 'multiply');
    const target = parseCompoundAssignTarget();
    consume('KEYWORD', 'by');
    const value = parseExpression();
    consumeNewline();
    return { type: 'CompoundAssignStatement', op: 'multiply', target, value };
  }

  function parseDivideStatement(): CompoundAssignStatement {
    consume('KEYWORD', 'divide');
    const target = parseCompoundAssignTarget();
    consume('KEYWORD', 'by');
    const value = parseExpression();
    consumeNewline();
    return { type: 'CompoundAssignStatement', op: 'divide', target, value };
  }

  function parseTypeAnnotation(): TypeAnnotation {
    const tok = peek();
    if (isWord(tok, 'optional')) {
      advance();
      const inner = parseTypeAnnotation();
      if (inner.kind === 'optional') {
        throw new ParseError('redundant optional', tok);
      }
      return { kind: 'optional', element: inner };
    }
    if (isWord(tok, 'unique') && isKw(tokens[pos + 1], 'list')) {
      advance();
      consume('KEYWORD', 'list');
      consume('KEYWORD', 'of');
      return { kind: 'uniqueList', element: parseTypeAnnotation() };
    }
    if (isWord(tok, 'mutable') && tokens[pos + 1]?.type === 'IDENT') {
      const nameTok = tokens[pos + 1];
      const hint = nameTok?.type === 'IDENT' ? `; just write '${nameTok.value}'` : '';
      throw new ParseError(
        `redundant 'mutable' at type reference${hint} — mutability comes from the declaration`,
        tok,
      );
    }
    if (tok.type === 'KEYWORD' && tok.value === 'dictionary') {
      advance();
      consume('KEYWORD', 'from');
      const k = parseTypeAnnotation();
      consume('KEYWORD', 'to');
      const v = parseTypeAnnotation();
      return { kind: 'dict', keyType: k, valueType: v };
    }
    if (tok.type === 'KEYWORD' && tok.value === 'list') {
      advance();
      consume('KEYWORD', 'of');
      return { kind: 'list', element: parseTypeAnnotation() };
    }
    if (tok.type === 'TYPE') {
      advance();
      if (tok.value !== 'number' && tok.value !== 'string' && tok.value !== 'boolean') {
        throw new ParseError(`Invalid type '${tok.value}'`, tok);
      }
      return { kind: 'scalar', name: tok.value as ScalarTypeName };
    }
    if (tok.type === 'IDENT') {
      // Bare IDENT in a type annotation position is a struct/type-variable reference.
      // Generic struct instantiations are spelled `Name of T (and U)*`.
      advance();
      let typeArgs: TypeAnnotation[] | undefined;
      if (peek().type === 'KEYWORD' && peek().value === 'of') {
        advance();
        typeArgs = [parseTypeAnnotation()];
        while (peek().type === 'KEYWORD' && peek().value === 'and') {
          advance();
          typeArgs.push(parseTypeAnnotation());
        }
      }
      return { kind: 'struct', name: tok.value, typeArgs };
    }
    throw new ParseError(
      `Expected type annotation, got ${tok.type} '${tok.value}'`,
      tok,
    );
  }

  function parseFunctionDeclaration(exported: boolean): FunctionDeclaration {
    consume('KEYWORD', 'function');
    const nameTok = consumeCallableName();

    // A valid label / body-name token is IDENT or a non-stop KEYWORD.
    const isValidParamWord = (tok: Token): boolean => {
      if (tok.type === 'IDENT') return true;
      if (tok.type === 'KEYWORD' && !NAMED_ARG_STOP_KEYWORDS.has(tok.value)) return true;
      return false;
    };

    const consumeParamBodyName = (): Token => {
      const tok = peek();
      if (tok.type === 'IDENT') { advance(); return tok; }
      if (tok.type === 'KEYWORD') {
        if (NAMED_ARG_STOP_KEYWORDS.has(tok.value)) {
          throw new ParseError(
            `Cannot use reserved keyword '${tok.value}' as parameter name`,
            tok,
          );
        }
        advance();
        return tok;
      }
      throw new ParseError(
        `Expected parameter name, got ${tok.type} '${tok.value}'`,
        tok,
      );
    };

    const typeVars: string[] = [];
    if (isWord(peek(), 'over') && tokens[pos + 1]?.type === 'IDENT') {
      advance(); // consume `over`
      const firstTv = consume('IDENT');
      const seenTv = new Set<string>();
      seenTv.add(firstTv.value);
      typeVars.push(firstTv.value);
      while (peek().type === 'KEYWORD' && peek().value === 'and') {
        advance(); // consume `and`
        const tvTok = consume('IDENT');
        if (seenTv.has(tvTok.value)) {
          throw new ParseError(`duplicate type variable '${tvTok.value}' in 'over' clause`, tvTok);
        }
        seenTv.add(tvTok.value);
        typeVars.push(tvTok.value);
      }
    }

    const params: FunctionParam[] = [];

    // Reject the legacy paren form with an explicit error mentioning `takes`.
    if (peek().type === 'LPAREN') {
      throw new ParseError(
        `Function parameters use the 'takes' form now; parentheses are no longer allowed`,
        peek(),
      );
    }

    if (peek().type === 'KEYWORD' && peek().value === 'takes') {
      advance(); // consume `takes`

      // First param: TYPE IDENT, no label.
      const t0 = parseTypeAnnotation();
      const n0 = consumeParamBodyName();
      params.push({ paramType: t0, name: n0.value, label: null });

      // Subsequent params: LABEL TYPE IDENT
      while (true) {
        const next = peek();
        // Stop at `is` (start of body) or `returns` (return-type clause).
        if (next.type === 'KEYWORD' && (next.value === 'is' || next.value === 'returns')) break;
        if (!isValidParamWord(next)) {
          // Produce a targeted error for stop keywords used where a label is expected.
          if (next.type === 'KEYWORD' && NAMED_ARG_STOP_KEYWORDS.has(next.value)) {
            throw new ParseError(
              `Cannot use reserved keyword '${next.value}' as a parameter label`,
              next,
            );
          }
          throw new ParseError(
            `Expected parameter label or 'is', got ${next.type} '${next.value}'`,
            next,
          );
        }
        const labelTok = advance();
        const tN = parseTypeAnnotation();
        const nN = consumeParamBodyName();
        params.push({ paramType: tN, name: nN.value, label: labelTok.value });
      }
    }

    // Enforce body-name uniqueness.
    const seen = new Set<string>();
    for (const p of params) {
      if (seen.has(p.name)) {
        throw new ParseError(
          `Duplicate parameter name '${p.name}' in function '${nameTok.value}'`,
          nameTok,
        );
      }
      seen.add(p.name);
    }

    // Optional `returns TYPE` clause (before `is`).
    let returnType: TypeAnnotation | null = null;
    if (peek().type === 'KEYWORD' && peek().value === 'returns') {
      advance();
      returnType = parseTypeAnnotation();
    }

    consume('KEYWORD', 'is');
    consumeNewline();
    consume('INDENT');

    const body: Statement[] = [];
    functionBodyDepth++;
    try {
      while (peek().type !== 'DEDENT' && peek().type !== 'EOF') {
        if (peek().type === 'NEWLINE') { advance(); continue; }
        body.push(parseStatement());
      }
    } finally {
      functionBodyDepth--;
    }

    consume('DEDENT');
    consume('KEYWORD', 'end');
    expectEndQualifier('function');
    consumeNewline();

    return { type: 'FunctionDeclaration', name: nameTok.value, typeVars, params, returnType, body, exported };
  }

  function parseExportStatement(): FunctionDeclaration | StructDeclaration | TypeAliasDeclaration | ConstantDeclaration {
    const exportTok = consume('KEYWORD', 'export');
    if (peek().type === 'KEYWORD' && peek().value === 'variable') {
      throw new ParseError(
        `cannot export a variable — only constants can be exported (use 'export constant')`,
        peek(),
      );
    }
    if (peek().type === 'KEYWORD' && peek().value === 'constant') {
      const cd = parseConstantStatement();
      cd.exported = true;
      (cd as any).line = exportTok.line;
      (cd as any).col = exportTok.col;
      (cd as any).length = Math.max(1, exportTok.value.length);
      (cd as any).file = exportTok.file;
      return cd;
    }
    if (isWord(peek(), 'mutable') && isKw(tokens[pos + 1], 'struct')) {
      const sd = parseStructDeclaration(true, true);
      (sd as any).line = exportTok.line;
      (sd as any).col = exportTok.col;
      (sd as any).length = Math.max(1, exportTok.value.length);
      (sd as any).file = exportTok.file;
      return sd;
    }
    if (peek().type === 'KEYWORD' && peek().value === 'struct') {
      const sd = parseStructDeclaration(true, false);
      (sd as any).line = exportTok.line;
      (sd as any).col = exportTok.col;
      (sd as any).length = Math.max(1, exportTok.value.length);
      (sd as any).file = exportTok.file;
      return sd;
    }
    if (isWord(peek(), 'type')) {
      const td = parseTypeAliasDeclaration(true);
      (td as any).line = exportTok.line;
      (td as any).col = exportTok.col;
      (td as any).length = Math.max(1, exportTok.value.length);
      (td as any).file = exportTok.file;
      return td;
    }
    if (peek().type !== 'KEYWORD' || peek().value !== 'function') {
      throw new ParseError(
        `'export' must be followed by 'function', 'constant', 'struct', 'mutable struct', or 'type'`,
        peek(),
      );
    }
    const fn = parseFunctionDeclaration(true);
    (fn as any).line = exportTok.line;
    (fn as any).col = exportTok.col;
    (fn as any).length = Math.max(1, exportTok.value.length);
    (fn as any).file = exportTok.file;
    return fn;
  }

  function parseStructDeclaration(exported: boolean, mutable = false): StructDeclaration {
    const mutableTok = mutable ? consumeWord('mutable') : null;
    const structTok = consume('KEYWORD', 'struct');
    const nameTok = consume('IDENT');
    rejectReservedTypeName(nameTok, 'struct');
    const typeVars: string[] = [];
    if (isWord(peek(), 'over')) {
      advance();
      const firstTv = consume('IDENT');
      const seenTv = new Set<string>();
      seenTv.add(firstTv.value);
      typeVars.push(firstTv.value);
      while (peek().type === 'KEYWORD' && peek().value === 'and') {
        advance();
        const tvTok = consume('IDENT');
        if (seenTv.has(tvTok.value)) {
          throw new ParseError(`duplicate type variable '${tvTok.value}' in 'over' clause`, tvTok);
        }
        seenTv.add(tvTok.value);
        typeVars.push(tvTok.value);
      }
    }
    consumeNewline();
    const fields: StructField[] = [];
    let formatExpr: Expression | null = null;
    if (peek().type === 'INDENT') {
      consume('INDENT');
      while (peek().type !== 'DEDENT' && peek().type !== 'EOF') {
        if (peek().type === 'NEWLINE') { advance(); continue; }
        // Contextual recognition of `format is EXPR` clause. Must appear
        // after all fields and at most once. After it, no more fields.
        if (peek().type === 'IDENT' && peek().value === 'format'
            && pos + 1 < tokens.length
            && tokens[pos + 1].type === 'KEYWORD'
            && tokens[pos + 1].value === 'is') {
          const formatTok = advance(); // 'format' IDENT
          consume('KEYWORD', 'is');
          if (formatExpr !== null) {
            throw new ParseError(
              `duplicate 'format is' in struct '${nameTok.value}'`,
              formatTok,
            );
          }
          // Accept `[the] result of CALL` as the body (parallel to other `is`
          // host slots like `constant X is the result of f y`). Otherwise
          // parse a normal expression.
          const callForm = tryConsumeTheResultOf(false);
          if (callForm) {
            formatExpr = callForm;
          } else {
            formatExpr = parseExpression();
          }
          consumeNewline();
          // After `format is`, only blank lines may appear before DEDENT.
          while (peek().type === 'NEWLINE') advance();
          if (peek().type !== 'DEDENT' && peek().type !== 'EOF') {
            const next = peek();
            // Could be another format is (dup) or a field decl.
            if (next.type === 'IDENT' && next.value === 'format'
                && pos + 1 < tokens.length
                && tokens[pos + 1].type === 'KEYWORD'
                && tokens[pos + 1].value === 'is') {
              throw new ParseError(
                `duplicate 'format is' in struct '${nameTok.value}'`,
                next,
              );
            }
            throw new ParseError(
              `field declaration after 'format is' in struct '${nameTok.value}'`,
              next,
            );
          }
          continue;
        }
        const fieldType = parseTypeAnnotation();
        const fieldNameTok = peek();
        if (fieldNameTok.type !== 'IDENT' && fieldNameTok.type !== 'KEYWORD') {
          throw new ParseError(`Expected field name, got ${fieldNameTok.type} '${fieldNameTok.value}'`, fieldNameTok);
        }
        advance();
        fields.push({ name: fieldNameTok.value, fieldType });
        consumeNewline();
      }
      consume('DEDENT');
    }
    consume('KEYWORD', 'end');
    expectEndQualifier('struct');
    consumeNewline();
    const node: StructDeclaration = {
      type: 'StructDeclaration',
      name: nameTok.value,
      typeVars,
      fields,
      exported,
      mutable,
      formatExpr,
    };
    (node as any).line = (mutableTok ?? structTok).line;
    (node as any).col = (mutableTok ?? structTok).col;
    (node as any).length = Math.max(1, (mutableTok ?? structTok).value.length);
    (node as any).file = (mutableTok ?? structTok).file;
    return node;
  }

  // `optional` always means the optional type constructor in a type position,
  // so a struct / alias of that name could never be referenced.
  function rejectReservedTypeName(nameTok: Token, what: string): void {
    if (nameTok.value === 'optional') {
      throw new ParseError(
        `cannot name a ${what} 'optional' — 'optional' is the optional type constructor`,
        nameTok,
      );
    }
  }

  function parseTypeAliasDeclaration(exported: boolean): TypeAliasDeclaration {
    const typeTok = consumeWord('type');
    if (functionBodyDepth > 0) {
      throw new ParseError(
        `'type' alias declarations may only appear at module top level`,
        typeTok,
      );
    }
    const nameTok = consume('IDENT');
    rejectReservedTypeName(nameTok, 'type alias');
    consume('KEYWORD', 'is');
    const body = parseTypeAnnotation();
    consumeNewline();
    const node: TypeAliasDeclaration = {
      type: 'TypeAliasDeclaration',
      name: nameTok.value,
      body,
      exported,
    };
    (node as any).line = typeTok.line;
    (node as any).col = typeTok.col;
    (node as any).length = Math.max(1, typeTok.value.length);
    (node as any).file = typeTok.file;
    return node;
  }

  function parseUseStatement(): UseStatement {
    const useTok = consume('KEYWORD', 'use');
    const names: string[] = [];
    const nameLocs: Array<{ line: number; col: number; length: number; file?: string }> = [];
    const firstName = consumeCallableName();
    names.push(firstName.value);
    nameLocs.push({ line: firstName.line, col: firstName.col, length: firstName.value.length, file: firstName.file });
    while (peek().type === 'COMMA') {
      consume('COMMA');
      const n = consumeCallableName();
      names.push(n.value);
      nameLocs.push({ line: n.line, col: n.col, length: n.value.length, file: n.file });
    }
    const seen = new Set<string>();
    for (let i = 0; i < names.length; i++) {
      if (seen.has(names[i])) {
        throw new ChatterError(
          `duplicate name '${names[i]}' in use statement`,
          { line: nameLocs[i].line, col: nameLocs[i].col, length: nameLocs[i].length, file: nameLocs[i].file },
        );
      }
      seen.add(names[i]);
    }
    consume('KEYWORD', 'from');
    const pathTok = consume('STRING');
    consumeNewline();
    const node: UseStatement = {
      type: 'UseStatement',
      names,
      path: pathTok.value,
      nameLocs,
      pathLoc: { line: pathTok.line, col: pathTok.col, length: pathTok.value.length + 2, file: pathTok.file },
    };
    (node as any).line = useTok.line;
    (node as any).col = useTok.col;
    (node as any).length = Math.max(1, useTok.value.length);
    (node as any).file = useTok.file;
    return node;
  }

  function parseReturnStatement(): ReturnStatement {
    consume('KEYWORD', 'return');
    if (peek().type === 'NEWLINE') {
      advance();
      return { type: 'ReturnStatement', value: null };
    }
    const precall = tryConsumeTheResultOf();
    if (precall) {
      const itExpr: Expression = { type: 'ItExpression' };
      return { type: 'ReturnStatement', value: itExpr, precall };
    }
    const value = parseExpression();
    consumeNewline();
    return { type: 'ReturnStatement', value };
  }

  function parseExitRepeatStatement(): ExitRepeatStatement {
    const exitTok = consumeWord('exit');
    const nextTok = peek();
    if (nextTok.type !== 'KEYWORD' || nextTok.value !== 'repeat') {
      throw new ParseError(
        `expected 'repeat' after 'exit', got ${nextTok.type} '${nextTok.value}'`,
        nextTok,
      );
    }
    advance();
    consumeNewline();
    const stmt: ExitRepeatStatement = { type: 'ExitRepeatStatement' };
    withLoc(stmt, exitTok);
    return stmt;
  }

  function parseNextRepeatStatement(): NextRepeatStatement {
    const nextKwTok = consumeWord('next');
    const after = peek();
    if (after.type !== 'KEYWORD' || after.value !== 'repeat') {
      throw new ParseError(
        `expected 'repeat' after 'next', got ${after.type} '${after.value}'`,
        after,
      );
    }
    advance();
    consumeNewline();
    const stmt: NextRepeatStatement = { type: 'NextRepeatStatement' };
    withLoc(stmt, nextKwTok);
    return stmt;
  }

  function parseCallStatement(consumeTerminator: boolean = true): CallStatement {
    const nameTok = consumeCallableName();
    const args: Array<{ name: string | null; value: Expression }> = [];

    // First positional arg (optional): anything that can start an expression.
    if (canStartExpression(peek())) {
      args.push({ name: null, value: parseExpressionNoWith() });
    }

    // Named args: (IDENT | allowed KEYWORD) followed by an expression.
    while (true) {
      const tok = peek();
      if (tok.type === 'IDENT') {
        const paramName = advance().value;
        const value = parseExpressionNoWith();
        args.push({ name: paramName, value });
        continue;
      }
      if (tok.type === 'KEYWORD' && !NAMED_ARG_STOP_KEYWORDS.has(tok.value)) {
        const paramName = advance().value;
        const value = parseExpressionNoWith();
        args.push({ name: paramName, value });
        continue;
      }
      break;
    }

    if (consumeTerminator) {
      // Targeted error: if the next token is a reserved keyword that the user
      // likely intended as a separator label, point that out rather than the
      // generic "Expected NEWLINE" message.
      const tok = peek();
      if (
        tok.type === 'KEYWORD' &&
        NAMED_ARG_STOP_KEYWORDS.has(tok.value) &&
        tok.value !== 'end' &&
        tok.value !== 'else'
      ) {
        throw new ParseError(
          `Cannot use reserved keyword '${tok.value}' as a named-argument label in call to '${nameTok.value}'`,
          tok,
        );
      }
      consumeNewline();
    }
    return { type: 'CallStatement', name: nameTok.value, args };
  }

  function parseIfStatement(): IfStatement {
    consume('KEYWORD', 'if');
    const firstCond = parseExpression();
    consumeNewline();
    consume('INDENT');
    const firstBody = parseBlock();
    consume('DEDENT');

    const branches: IfBranch[] = [{ condition: firstCond, body: firstBody }];
    let elseBody: Statement[] | null = null;

    // Handle `else if` (chained) and a final `else`.
    while (peek().type === 'KEYWORD' && peek().value === 'else') {
      // Peek past `else` to see if it's `else if`
      const next = tokens[pos + 1];
      if (next && next.type === 'KEYWORD' && next.value === 'if') {
        advance(); // else
        advance(); // if
        const cond = parseExpression();
        consumeNewline();
        consume('INDENT');
        const body = parseBlock();
        consume('DEDENT');
        branches.push({ condition: cond, body });
        continue;
      }
      // plain else
      advance();
      consumeNewline();
      consume('INDENT');
      elseBody = parseBlock();
      consume('DEDENT');
      break;
    }

    consume('KEYWORD', 'end');
    expectEndQualifier('if');
    consumeNewline();

    return { type: 'IfStatement', branches, elseBody };
  }

  function parseBlock(): Statement[] {
    const stmts: Statement[] = [];
    while (peek().type !== 'DEDENT' && peek().type !== 'EOF') {
      if (peek().type === 'NEWLINE') { advance(); continue; }
      stmts.push(parseStatement());
    }
    return stmts;
  }

  function parseRepeatStatement(): RepeatStatement {
    consume('KEYWORD', 'repeat');
    const next = peek();

    let result: RepeatStatement;

    const afterNext = tokens[pos + 1];
    if (isWord(next, 'forever') && (afterNext?.type === 'NEWLINE' || afterNext?.type === 'EOF')) {
      advance();
      result = { type: 'RepeatStatement', kind: 'forever', body: [] };
    } else if (next.type === 'KEYWORD' && next.value === 'with') {
      advance();
      const varTok = peek();
      if (varTok.type !== 'IDENT') {
        throw new ParseError(
          `Expected loop variable name, got ${varTok.type} '${varTok.value}'`,
          varTok,
        );
      }
      advance();
      const after = peek();
      if (after.type === 'KEYWORD' && after.value === 'in') {
        advance();
        const listExpr = parseExpression();
        result = {
          type: 'RepeatStatement',
          kind: 'list',
          varName: varTok.value,
          list: listExpr,
          body: [],
        };
      } else {
        consume('KEYWORD', 'from');
        const fromExpr = parseExpression();
        let toExpr: Expression;
        let stepExpr: Expression | undefined;
        let direction: 'up' | 'down';
        if (isWord(peek(), 'down') && isKw(tokens[pos + 1], 'to')) {
          advance();
          consume('KEYWORD', 'to');
          toExpr = parseExpression();
          direction = 'down';
          if (peek().type === 'KEYWORD' && peek().value === 'by') {
            throw new ParseError(
              `'repeat with ... from A down to B' does not support 'by' in v1`,
              peek(),
            );
          }
        } else {
          consume('KEYWORD', 'to');
          toExpr = parseExpression();
          direction = 'up';
          if (peek().type === 'KEYWORD' && peek().value === 'by') {
            advance();
            stepExpr = parseExpression();
          }
        }
        result = {
          type: 'RepeatStatement',
          kind: 'range',
          direction,
          varName: varTok.value,
          from: fromExpr,
          to: toExpr,
          ...(stepExpr !== undefined ? { step: stepExpr } : {}),
          body: [],
        };
      }
    } else if (next.type === 'KEYWORD' && next.value === 'while') {
      advance();
      const cond = parseExpression();
      result = { type: 'RepeatStatement', kind: 'while', condition: cond, body: [] };
    } else {
      const count = parseExpression();
      consumeWord('times');
      result = { type: 'RepeatStatement', kind: 'times', count, body: [] };
    }

    consumeNewline();
    consume('INDENT');
    const body = parseBlock();
    consume('DEDENT');
    consume('KEYWORD', 'end');
    expectEndQualifier('repeat');
    consumeNewline();

    result.body = body;
    return result;
  }

  function parseAppendStatement(): AppendStatement {
    consume('KEYWORD', 'append');
    const value = parseExpression();
    consume('KEYWORD', 'to');
    const t = parseMutationTarget();
    consumeNewline();
    return { type: 'AppendStatement', ...t, value };
  }

  function parsePrependStatement(): PrependStatement {
    consume('KEYWORD', 'prepend');
    const value = parseExpression();
    consume('KEYWORD', 'to');
    const t = parseMutationTarget();
    consumeNewline();
    return { type: 'PrependStatement', ...t, value };
  }

  function parseInsertStatement(): InsertStatement {
    consume('KEYWORD', 'insert');
    const value = parseExpression();
    consume('KEYWORD', 'at');
    const index = parseExpression();
    consume('KEYWORD', 'in');
    const t = parseMutationTarget();
    consumeNewline();
    return { type: 'InsertStatement', ...t, index, value };
  }

  function parseRemoveStatement(): RemoveItemStatement | RemoveValueStatement {
    consume('KEYWORD', 'remove');
    consumeOptionalTheBeforeTarget();
    // `remove item N from NAME` — list element-by-index removal (existing).
    // `remove EXPR from NAME` — unique-list value removal (new).
    if (peek().type === 'KEYWORD' && peek().value === 'item') {
      advance();
      const index = parseExpression();
      consume('KEYWORD', 'from');
      const t = parseMutationTarget();
      consumeNewline();
      return { type: 'RemoveItemStatement', ...t, index };
    }
    const value = parseExpression();
    consume('KEYWORD', 'from');
    const t = parseMutationTarget();
    consumeNewline();
    return { type: 'RemoveValueStatement', ...t, value };
  }

  // `read file EXPR` — sugar for reading a text file. Assigns the
  // resulting list of lines to `it`.
  function parseReadFileStatement(): ReadFileStatement {
    consumeWord('read');
    consumeWord('file');
    const path = parseExpression();
    consumeNewline();
    return { type: 'ReadFileStatement', path };
  }

  // `sort EXPR [by KEY-EXPR] [ascending|descending] (then by KEY-EXPR [ascending|descending])*`
  // Continuation `then by` may appear on the same line or on a following line
  // at same-or-greater indent than `sort`. DEDENT before `then` is rejected.
  function parseSortStatement(): SortStatement {
    consume('KEYWORD', 'sort');
    const list = parseExpression();
    const keys: SortKey[] = [];
    let firstKey: Expression | undefined;
    if (peek().type === 'KEYWORD' && peek().value === 'by') {
      advance();
      firstKey = parseHofSlot(true, "'sort by'");
    }
    let firstDesc = false;
    if (peek().type === 'KEYWORD' && (peek().value === 'ascending' || peek().value === 'descending')) {
      firstDesc = peek().value === 'descending';
      advance();
    }
    keys.push({ key: firstKey, descending: firstDesc });

    let indentsConsumed = 0;
    while (true) {
      const savedPos = pos;
      let sawDedent = false;
      while (
        peek().type === 'NEWLINE' ||
        peek().type === 'INDENT' ||
        peek().type === 'DEDENT'
      ) {
        if (peek().type === 'DEDENT') { sawDedent = true; advance(); continue; }
        if (peek().type === 'INDENT') indentsConsumed++;
        advance();
      }
      if (peek().type === 'IDENT' && peek().value === 'then') {
        if (sawDedent) {
          throw new ParseError(
            `'then by' continuation must be at same or greater indent than 'sort'`,
            peek(),
          );
        }
        advance(); // 'then'
        if (!(peek().type === 'KEYWORD' && peek().value === 'by')) {
          throw new ParseError(`expected 'by' after 'then'`, peek());
        }
        advance(); // 'by'
        const k = parseHofSlot(true, "'sort by'");
        let desc = false;
        if (peek().type === 'KEYWORD' && (peek().value === 'ascending' || peek().value === 'descending')) {
          desc = peek().value === 'descending';
          advance();
        }
        keys.push({ key: k, descending: desc });
      } else {
        // Restore: undo any consumed trivia (we don't want to swallow NEWLINE
        // / INDENT / DEDENT that belong to the next statement).
        pos = savedPos;
        break;
      }
    }

    if (keys.length > 1 && keys[0].key === undefined) {
      throw new ParseError(
        `cannot combine plain 'sort' with 'then by'; specify 'by' for the first key`,
        peek(),
      );
    }

    consumeNewline();
    // Consume trailing DEDENTs that match INDENTs we ate during continuation.
    for (let i = 0; i < indentsConsumed; i++) {
      consume('DEDENT');
    }
    return { type: 'SortStatement', list, keys };
  }

  function parseHofStatement(): HofStatement {
    const opTok = advance(); // consumes 'map' / 'filter' / 'reduce'
    let expr: MapExpression | FilterExpression | ReduceExpression;
    if (opTok.value === 'map') {
      expr = parseMapTail(opTok, true);
    } else if (opTok.value === 'filter') {
      expr = parseFilterTail(opTok, true);
    } else {
      expr = parseReduceTail(opTok, true);
    }
    consumeNewline();
    const node: HofStatement = { type: 'HofStatement', expr };
    withLoc(node, opTok);
    return node;
  }

  // --- Expression parsing with precedence ---

  function parseExpression(): Expression {
    const startTok = peek();
    let expr = parseLogical();
    if ((expr as any).line === undefined) withLoc(expr, startTok);
    // With-postfix: greedy `with FIELD EXPR (, FIELD EXPR)*` chain.
    while (peek().type === 'KEYWORD' && peek().value === 'with') {
      advance();
      const updates: Array<{ name: string; value: Expression }> = [];
      const parsePair = () => {
        const fnTok = peek();
        if (fnTok.type !== 'IDENT' && fnTok.type !== 'KEYWORD') {
          throw new ParseError(
            `Expected field name after 'with', got ${fnTok.type} '${fnTok.value}'`,
            fnTok,
          );
        }
        advance();
        const value = parseLogical();
        updates.push({ name: fnTok.value, value });
      };
      parsePair();
      while (peek().type === 'COMMA' && isFieldNameAfterComma(pos + 1)) {
        advance();
        parsePair();
      }
      const node: StructWithExpression = {
        type: 'StructWithExpression',
        target: expr,
        updates,
      };
      withLoc(node, startTok);
      expr = node;
    }
    return expr;
  }

  // parseExpression without the trailing `with`-postfix — used inside
  // `make X with F1 V1, F2 V2 ...` to keep `with` semantics greedy
  // for the make-construction clause.
  function parseExpressionNoWith(): Expression {
    const startTok = peek();
    const expr = parseLogical();
    if ((expr as any).line === undefined) withLoc(expr, startTok);
    return expr;
  }

  // Flat `and`/`or` level — no mixing without parentheses.
  function parseLogical(): Expression {
    let left = parseLogicalNot();
    let firstOp: string | null = null;
    while (peek().type === 'KEYWORD' && (peek().value === 'and' || peek().value === 'or')) {
      const op = peek().value;
      if (firstOp === null) {
        firstOp = op;
      } else if (op !== firstOp) {
        throw new ParseError(
          `Mixing 'and' and 'or' requires parentheses`,
          peek(),
        );
      }
      advance();
      const right = parseLogicalNot();
      left = { type: 'BinaryExpression', operator: op, left, right } as BinaryExpression;
    }
    return left;
  }

  function parseLogicalNot(): Expression {
    if (peek().type === 'KEYWORD' && peek().value === 'not') {
      advance();
      const operand = parseLogicalNot();
      return { type: 'UnaryExpression', operator: 'not', operand } as UnaryExpression;
    }
    return parseEquality();
  }

  // `does not contain` — the negated form of `contains`. `does` and
  // `contain` are not reserved; only this exact three-word sequence in
  // operator position is recognised.
  function atDoesNotContain(): boolean {
    const n0 = peek();
    const n1 = tokens[pos + 1];
    const n2 = tokens[pos + 2];
    return n0.type === 'IDENT' && n0.value === 'does'
      && n1?.type === 'KEYWORD' && n1.value === 'not'
      && n2?.type === 'IDENT' && n2.value === 'contain';
  }

  function parseEquality(): Expression {
    let left = parseConcat();
    while (
      (peek().type === 'KEYWORD' && peek().value === 'is') ||
      (peek().type === 'KEYWORD' && peek().value === 'contains') ||
      atDoesNotContain()
    ) {
      if (peek().type === 'IDENT') {
        // `X does not contain Y` ≡ `not (X contains Y)`
        advance(); advance(); advance();
        const right = parseConcat();
        const contains = { type: 'BinaryExpression', operator: 'contains', left, right } as BinaryExpression;
        left = { type: 'UnaryExpression', operator: 'not', operand: contains } as UnaryExpression;
        continue;
      }
      if (peek().value === 'contains') {
        advance();
        const right = parseConcat();
        left = { type: 'BinaryExpression', operator: 'contains', left, right } as BinaryExpression;
        continue;
      }
      advance(); // consume `is`
      // `is empty` / `is not empty` — polymorphic emptiness predicate over
      // strings and lists. `empty` is a reserved keyword (from `empty list of`),
      // so this is disambiguated contextually: after `is` / `is not` it is the
      // emptiness predicate, not a list literal.
      {
        const n0 = peek();
        // `is empty optional T` is a comparison with a typed none, not the
        // emptiness predicate — fall through to ordinary equality parsing.
        if (n0.type === 'KEYWORD' && n0.value === 'empty' && !nextIsOptional(1)) {
          advance();
          left = { type: 'IsEmptyExpression', target: left } as any;
          continue;
        }
        if (n0.type === 'KEYWORD' && n0.value === 'not') {
          const n1 = tokens[pos + 1];
          if (n1?.type === 'KEYWORD' && n1.value === 'empty' && !nextIsOptional(2)) {
            advance(); advance();
            const empty = { type: 'IsEmptyExpression', target: left } as any;
            left = { type: 'UnaryExpression', operator: 'not', operand: empty } as UnaryExpression;
            continue;
          }
        }
      }
      // Char-class predicates: `is a digit`, `is a letter`, `is whitespace`.
      // `a`, `digit`, `letter`, `whitespace` are plain identifiers (not reserved keywords);
      // we parse them contextually.
      {
        const n0 = peek();
        const n1 = tokens[pos + 1];
        // `is a digit` / `is a letter`
        if (n0.type === 'IDENT' && n0.value === 'a'
            && n1?.type === 'IDENT' && (n1.value === 'digit' || n1.value === 'letter')) {
          advance(); advance();
          const klass = n1.value as 'digit' | 'letter';
          left = { type: 'IsCharClassExpression', target: left, charClass: klass } as any;
          continue;
        }
        // `is whitespace`
        if (n0.type === 'IDENT' && n0.value === 'whitespace') {
          advance();
          left = { type: 'IsCharClassExpression', target: left, charClass: 'whitespace' } as any;
          continue;
        }
      }
      let op: '==' | '!=' | '<' | '<=' | '>' | '>=' = '==';
      const next = peek();
      if (next.type === 'KEYWORD' && next.value === 'not') {
        advance();
        op = '!=';
      } else if (next.type === 'KEYWORD' && next.value === 'less') {
        advance();
        consumeWord('than');
        op = '<';
        if (peek().type === 'KEYWORD' && peek().value === 'or' &&
            isWord(tokens[pos + 1], 'equal')) {
          advance(); advance();
          consume('KEYWORD', 'to');
          op = '<=';
        }
      } else if (next.type === 'KEYWORD' && next.value === 'greater') {
        advance();
        consumeWord('than');
        op = '>';
        if (peek().type === 'KEYWORD' && peek().value === 'or' &&
            isWord(tokens[pos + 1], 'equal')) {
          advance(); advance();
          consume('KEYWORD', 'to');
          op = '>=';
        }
      } else if (next.type === 'KEYWORD' && next.value === 'at') {
        advance();
        const after = peek();
        if (isWord(after, 'least')) {
          advance();
          op = '>=';
        } else if (isWord(after, 'most')) {
          advance();
          op = '<=';
        } else {
          throw new ParseError(
            `Expected 'least' or 'most' after 'is at', got ${after.type} '${after.value}'`,
            after,
          );
        }
      }
      const right = parseConcat();
      left = { type: 'BinaryExpression', operator: op, left, right } as BinaryExpression;
    }
    return left;
  }

  function parseConcat(): Expression {
    let left = parseAdditive();
    while (peek().type === 'OP' && peek().value === '&') {
      advance();
      const right = parseAdditive();
      left = { type: 'BinaryExpression', operator: '&', left, right } as BinaryExpression;
    }
    return left;
  }

  function parseAdditive(): Expression {
    let left = parseMultiplicative();
    while (peek().type === 'OP' && (peek().value === '+' || peek().value === '-')) {
      const op = advance().value;
      const right = parseMultiplicative();
      left = { type: 'BinaryExpression', operator: op, left, right } as BinaryExpression;
    }
    return left;
  }

  function parseMultiplicative(): Expression {
    let left = parseExponential();
    // `**` is a distinct token so peek().value === '*' only matches single `*`
    while (
      (peek().type === 'OP' && (peek().value === '*' || peek().value === '/')) ||
      (peek().type === 'KEYWORD' && peek().value === 'mod')
    ) {
      const tok = advance();
      const op = tok.value === 'mod' ? 'mod' : tok.value;
      const right = parseExponential();
      left = { type: 'BinaryExpression', operator: op, left, right } as BinaryExpression;
    }
    return left;
  }

  function parseExponential(): Expression {
    let left = parsePrimary();
    while (peek().type === 'OP' && peek().value === '**') {
      advance();
      const right = parsePrimary();
      left = { type: 'BinaryExpression', operator: '**', left, right } as BinaryExpression;
    }
    return left;
  }

  function parsePrimary(): Expression {
    consumeOptionalTheBeforeNoun();
    // Optional cosmetic `an` before an empty literal: `an empty list of T`,
    // `an empty optional T`, etc. `an` is not reserved; it is only dropped
    // when immediately followed by `empty`. Because the emptiness predicate
    // (`is empty`) only matches `empty` directly after `is` / `to be`,
    // `x is an empty` reaches here and fails for lack of a type.
    let sawAn = false;
    if (peek().type === 'IDENT' && peek().value === 'an'
        && tokens[pos + 1]?.type === 'KEYWORD' && tokens[pos + 1].value === 'empty') {
      advance();
      sawAn = true;
    }
    const tok = peek();

    // `end` as index-slot sentinel — only inside the index slot of
    // character/characters/item forms. Elsewhere, `end` remains a reserved
    // keyword (block terminator) and parsing falls through to the usual path.
    if (indexSlotDepth > 0 && tok.type === 'KEYWORD' && tok.value === 'end') {
      advance();
      return { type: 'EndIndexSentinel' } as EndIndexSentinel;
    }

    // Unary minus: `-EXPR` where EXPR is another primary.
    // Binds tighter than `**` so `-2 ** 2` is `(-2) ** 2 = 4`. Matches how
    // most people read a negative literal.
    if (tok.type === 'OP' && tok.value === '-') {
      advance();
      const operand = parsePrimary();
      return { type: 'UnaryExpression', operator: '-', operand } as UnaryExpression;
    }

    // Contextual (non-reserved) noun words. These are recognised by shape and
    // take precedence over field access / identifiers — even inside index
    // slots — whenever the shape matches.
    if (tok.type === 'IDENT') {
      const t1 = tokens[pos + 1];
      if (tok.value === 'unique' && isKw(t1, 'list')) {
        // `unique list of EXPR (, EXPR)*` — nonempty unique-list literal.
        advance();
        consume('KEYWORD', 'list');
        consume('KEYWORD', 'of');
        const elements: Expression[] = [];
        elements.push(parsePrimary());
        while (peek().type === 'COMMA') {
          advance();
          elements.push(parsePrimary());
        }
        return { type: 'UniqueListLiteral', kind: 'nonempty', elementType: null, elements } as UniqueListLiteral;
      }
      if (tok.value === 'last' && isKw(t1, 'character')) {
        advance(); advance();
        consume('KEYWORD', 'of');
        const target = parsePrimary();
        return { type: 'LastCharacterExpression', target } as LastCharacterExpression;
      }
      if (tok.value === 'last' && isKw(t1, 'item')) {
        advance(); advance();
        consume('KEYWORD', 'of');
        const target = parsePrimary();
        return { type: 'LastItemExpression', target } as LastItemExpression;
      }
      if (tok.value === 'length' && isKw(t1, 'of')) {
        advance(); advance();
        const target = parsePrimary();
        return { type: 'LengthExpression', target } as LengthExpression;
      }
      // `lines of file EXPR` — read text file into a list of strings. When
      // nothing expression-like follows `file`, `lines of file` is ordinary
      // field access on a binding named `file`.
      if (tok.value === 'lines' && isKw(t1, 'of') && isWord(tokens[pos + 2], 'file')
          && tokens[pos + 3] !== undefined && canStartExpression(tokens[pos + 3])) {
        advance(); advance(); advance();
        const path = parsePrimary();
        return { type: 'ReadFileLinesExpression', path } as ReadFileLinesExpression;
      }
    }

    // List literals and list-read prefix forms
    if (tok.type === 'KEYWORD') {
      if (tok.value === 'dictionary') {
        // `dictionary KEY to VALUE (, KEY to VALUE)*` — nonempty literal.
        advance();
        const entries: Array<{ key: Expression; value: Expression }> = [];
        const parseEntry = () => {
          const key = parsePrimary();
          consume('KEYWORD', 'to');
          const value = parsePrimary();
          entries.push({ key, value });
        };
        parseEntry();
        while (peek().type === 'COMMA') {
          advance();
          parseEntry();
        }
        return { type: 'DictionaryLiteral', kind: 'nonempty', keyType: null, valueType: null, entries } as DictionaryLiteral;
      }
      if (tok.value === 'list') {
        // `list of EXPR (, EXPR)*` — nonempty list literal.
        advance();
        consume('KEYWORD', 'of');
        // Reject nested `list of list of ...`
        const elements: Expression[] = [];
        elements.push(parsePrimary());
        while (peek().type === 'COMMA') {
          advance();
          elements.push(parsePrimary());
        }
        return { type: 'ListLiteral', kind: 'nonempty', elementType: null, elements } as ListLiteral;
      }
      if (tok.value === 'empty') {
        advance();
        // `empty dictionary from K to V`
        if (peek().type === 'KEYWORD' && peek().value === 'dictionary') {
          advance();
          consume('KEYWORD', 'from');
          const kAnno = parseTypeAnnotation();
          consume('KEYWORD', 'to');
          const vAnno = parseTypeAnnotation();
          return {
            type: 'DictionaryLiteral',
            kind: 'empty',
            keyType: kAnno,
            valueType: vAnno,
            entries: [],
          } as DictionaryLiteral;
        }
        // `empty optional T` — an absent optional with an explicit type.
        // parseTypeAnnotation consumes `optional T` (and rejects
        // `optional optional T` as redundant).
        if (isWord(peek(), 'optional')) {
          const optionalType = parseTypeAnnotation();
          const node: import('./ast').NoneLiteral = { type: 'NoneLiteral', optionalType };
          return withLoc(node, tok);
        }
        // `empty unique list of T`
        if (isWord(peek(), 'unique') && isKw(tokens[pos + 1], 'list')) {
          advance();
          consume('KEYWORD', 'list');
          consume('KEYWORD', 'of');
          const elemAnno = parseTypeAnnotation();
          return {
            type: 'UniqueListLiteral',
            kind: 'empty',
            elementType: elemAnno,
            elements: [],
          } as UniqueListLiteral;
        }
        // `empty NAME` — type-alias reference; resolved at compile time
        // to one of the three concrete empty-aggregate shapes.
        if (peek().type === 'IDENT') {
          const idTok = peek();
          advance();
          return {
            type: 'EmptyAliasLiteral',
            name: idTok.value,
            loc: locOfToken(idTok),
          } as any;
        }
        if (peek().type !== 'KEYWORD' || peek().value !== 'list') {
          const phrase = sawAn ? 'an empty' : 'empty';
          throw new ParseError(
            `'${phrase}' must be followed by a type, e.g. '${phrase} list of number'`,
            peek(),
          );
        }
        consume('KEYWORD', 'list');
        consume('KEYWORD', 'of');
        const elemAnno = parseTypeAnnotation();
        return {
          type: 'ListLiteral',
          kind: 'empty',
          elementType: elemAnno,
          elements: [],
        } as ListLiteral;
      }
      if (tok.value === 'item') {
        advance();
        indexSlotDepth++;
        let index: Expression;
        try { index = parseExpression(); } finally { indexSlotDepth--; }
        consume('KEYWORD', 'of');
        const target = parsePrimary();
        return { type: 'ItemAccessExpression', index, target } as ItemAccessExpression;
      }
      if (tok.value === 'character') {
        // Two forms:
        //   `character N of S`     → CharacterAccessExpression (existing)
        //   `character of N`       → CharacterFromCodeExpression (new, code point → string)
        advance();
        if (peek().type === 'KEYWORD' && peek().value === 'of') {
          advance();
          const code = parsePrimary();
          return { type: 'CharacterFromCodeExpression', code } as any;
        }
        const index = (() => {
          indexSlotDepth++;
          try { return parseExpression(); } finally { indexSlotDepth--; }
        })();
        consume('KEYWORD', 'of');
        const target = parsePrimary();
        return { type: 'CharacterAccessExpression', index, target } as CharacterAccessExpression;
      }
      if (tok.value === 'characters') {
        advance();
        let from: Expression, to: Expression;
        indexSlotDepth++;
        try {
          from = parseExpression();
          consume('KEYWORD', 'to');
          to = parseExpression();
        } finally { indexSlotDepth--; }
        consume('KEYWORD', 'of');
        const target = parsePrimary();
        return { type: 'SubstringExpression', from, to, target } as SubstringExpression;
      }
      if (tok.value === 'items') {
        advance();
        let from: Expression, to: Expression;
        indexSlotDepth++;
        try {
          from = parseExpression();
          consume('KEYWORD', 'to');
          to = parseExpression();
        } finally { indexSlotDepth--; }
        consume('KEYWORD', 'of');
        const target = parsePrimary();
        return { type: 'ListSliceExpression', from, to, target } as ListSliceExpression;
      }
      if (tok.value === 'make') {
        // `make NAME with FIELD EXPR (, FIELD EXPR)*`
        const makeTok = advance();
        const nameTok = consume('IDENT');
        if (!(peek().type === 'KEYWORD' && peek().value === 'with')) {
          throw new ParseError(`Expected 'with' after 'make ${nameTok.value}'`, peek());
        }
        advance(); // 'with'
        const fields: Array<{ name: string; value: Expression; nameLine?: number; nameCol?: number; nameLength?: number; nameFile?: string }> = [];
        // Parse first FIELD EXPR pair.
        const parsePair = () => {
          const fnTok = peek();
          if (fnTok.type !== 'IDENT' && fnTok.type !== 'KEYWORD') {
            throw new ParseError(
              `Expected field name after 'with' in 'make ${nameTok.value}', got ${fnTok.type} '${fnTok.value}'`,
              fnTok,
            );
          }
          advance();
          const value = parseExpressionNoWith();
          fields.push({
            name: fnTok.value,
            value,
            nameLine: fnTok.line,
            nameCol: fnTok.col,
            nameLength: fnTok.value.length,
            nameFile: fnTok.file,
          });
        };
        parsePair();
        while (peek().type === 'COMMA' && isFieldNameAfterComma(pos + 1)) {
          advance();
          parsePair();
        }
        const node: MakeStructExpression = {
          type: 'MakeStructExpression',
          structName: nameTok.value,
          fields,
        };
        withLoc(node, makeTok);
        return node;
      }
      if (tok.value === 'map' || tok.value === 'filter' || tok.value === 'reduce') {
        const opTok = advance();
        if (opTok.value === 'map') return parseMapTail(opTok, false);
        if (opTok.value === 'filter') return parseFilterTail(opTok, false);
        return parseReduceTail(opTok, false);
      }
      if (tok.value === 'accumulator') {
        advance();
        return { type: 'IdentifierExpression', name: 'accumulator' } as IdentifierExpression;
      }
      if (indexSlotDepth === 0
          && tokens[pos + 1]?.type === 'KEYWORD' && tokens[pos + 1]?.value === 'of') {
        advance();
        advance();
        const target = parsePrimary();
        const node: FieldAccessExpression = { type: 'FieldAccessExpression', fieldName: tok.value, target };
        withLoc(node, tok);
        return node;
      }
    }

    if (tok.type === 'NUMBER') {
      advance();
      return { type: 'NumberLiteral', value: parseInt(tok.value, 10) } as NumberLiteral;
    }

    if (tok.type === 'STRING') {
      advance();
      return { type: 'StringLiteral', value: tok.value } as StringLiteral;
    }

    if (tok.type === 'IDENT') {
      // Contextual `code of EXPR` — code-point of single-char string.
      if (tok.value === 'code' && tokens[pos + 1]?.type === 'KEYWORD' && tokens[pos + 1]?.value === 'of') {
        advance(); // consume 'code'
        advance(); // consume 'of'
        const target = parsePrimary();
        return { type: 'CodeOfExpression', target } as any;
      }
      // Contextual `value of KEY in DICT` — dictionary lookup.
      // If `in` does not follow the (parsed) target, fall back to a regular
      // field-access expression (struct field named `value`).
      if (indexSlotDepth === 0
          && tok.value === 'value'
          && tokens[pos + 1]?.type === 'KEYWORD' && tokens[pos + 1]?.value === 'of') {
        advance(); // value
        advance(); // of
        const key = parsePrimary();
        if (peek().type === 'KEYWORD' && peek().value === 'in') {
          advance();
          const dict = parsePrimary();
          const node: DictGetExpression = { type: 'DictGetExpression', key, dict };
          withLoc(node, tok);
          return node;
        }
        // Fall back to field access on `value` field.
        const node: FieldAccessExpression = {
          type: 'FieldAccessExpression',
          fieldName: 'value',
          target: key,
        };
        withLoc(node, tok);
        return node;
      }
      // `IDENT of EXPR` → field access on a struct.
      // Disabled inside an index slot to avoid stealing the `of` from
      // `item N of L`, `character N of S`, `characters A to B of S`.
      if (indexSlotDepth === 0
          && tok.value !== 'it'
          && tokens[pos + 1]?.type === 'KEYWORD' && tokens[pos + 1]?.value === 'of') {
        advance(); // IDENT (field name)
        advance(); // 'of'
        const target = parsePrimary();
        const node: FieldAccessExpression = {
          type: 'FieldAccessExpression',
          fieldName: tok.value,
          target,
        };
        withLoc(node, tok);
        return node;
      }
      advance();
      if (tok.value === 'it') {
        return { type: 'ItExpression' } as ItExpression;
      }
      return { type: 'IdentifierExpression', name: tok.value } as IdentifierExpression;
    }

    // Allow keyword tokens as identifiers in expression position (e.g. param named `to`).
    // But reserved keywords (true/false/not/and/or/if/elif/else/end/is/print/set/function/return)
    // must not be consumed here — they either form their own expression shapes or end expressions.
    if (tok.type === 'KEYWORD') {
      if (tok.value === 'true' || tok.value === 'false') {
        advance();
        return { type: 'BooleanLiteral', value: tok.value === 'true' } as BooleanLiteral;
      }
      if (tok.value === 'none') {
        advance();
        const node: import('./ast').NoneLiteral = { type: 'NoneLiteral' };
        return withLoc(node, tok);
      }
      if (NAMED_ARG_STOP_KEYWORDS.has(tok.value)) {
        throw new ParseError(
          `Unexpected keyword '${tok.value}' in expression`,
          tok,
        );
      }
      advance();
      return { type: 'IdentifierExpression', name: tok.value } as IdentifierExpression;
    }

    if (tok.type === 'LPAREN') {
      advance();
      // Parens are a hard boundary — RPAREN is required, so inner expressions
      // can't bleed `of` out to an enclosing `item N of L` / `character N of S`
      // / `characters A to B of S`. Reset indexSlotDepth so field access
      // (`FIELD of EXPR`) and dict lookup (`value of K in D`) work normally.
      const savedIndexDepth = indexSlotDepth;
      indexSlotDepth = 0;
      let expr: Expression;
      try { expr = parseExpression(); } finally { indexSlotDepth = savedIndexDepth; }
      consume('RPAREN');
      return expr;
    }

    throw new ParseError(
      `Expected expression, got ${tok.type} '${tok.value}'`,
      tok,
    );
  }

  const program = parseProgram();
  if (diagnostics.length === 1) {
    throw diagnostics[0];
  }
  if (diagnostics.length > 1) {
    throw new AggregateChatterError(diagnostics);
  }
  return program;
}
