export type TokenType =
  | 'KEYWORD'
  | 'TYPE'
  | 'IDENT'
  | 'NUMBER'
  | 'STRING'
  | 'LPAREN'
  | 'RPAREN'
  | 'COMMA'
  | 'OP'
  | 'NEWLINE'
  | 'INDENT'
  | 'DEDENT'
  | 'EOF'
  | 'COMMENT';

export interface Token {
  type: TokenType;
  value: string;
  line: number;
  col: number;
  file?: string;
}

// Words that read like keywords but are NOT reserved — they lex as IDENT and
// are recognised contextually by the parser: times, forever, down, than,
// least, most, equal, over, file, unique, mutable, optional, lines, length,
// last, type, read, next, exit (plus the, an, code, value, keys, values, be,
// contain, does, a, digit, letter, whitespace, result, then, format).
const KEYWORDS = new Set([
  'say', 'constant', 'to', 'function', 'takes', 'returns', 'is', 'end', 'return',
  'true', 'false', 'not', 'and', 'or', 'if', 'else',
  'repeat', 'with', 'from', 'while',
  'less', 'greater', 'at',
  'variable', 'change', 'add', 'subtract', 'multiply', 'divide', 'by', 'mod',
  'list', 'of', 'empty', 'dictionary',
  'item', 'contains',
  'append', 'prepend', 'insert', 'in', 'remove',
  'character', 'characters',
  'items',
  'expect', 'fail',
  'use', 'export',
  'struct', 'make',
  'sort', 'map', 'filter', 'reduce',
  'using', 'where', 'starting', 'ascending', 'descending', 'accumulator',
  'none',
]);
const TYPES = new Set(['number', 'boolean', 'string']);

export function lex(source: string, filename?: string): Token[] {
  const tokens: Token[] = [];
  const lines = source.split('\n');
  const indentStack: number[] = [0];
  // Soft-layout flag: while true, suppress NEWLINE / INDENT / DEDENT and don't
  // touch the indent stack. Toggled on by `function` keyword and off by the
  // first `is` keyword that follows. Parentheses also enter soft layout, so
  // line breaks inside parenthesized expressions are ignored like Python.
  let inFunctionHeader = false;
  let parenDepth = 0;
  let continuedLineIndent: number | null = null;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const lineNum = lineIdx + 1;

    // Find first non-whitespace character
    let col = 0;
    while (col < line.length && (line[col] === ' ' || line[col] === '\t')) {
      col++;
    }

    // Skip blank lines and comment lines entirely
    if (col >= line.length || line[col] === '#') continue;

    const leadingWordMatch = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(line.slice(col));
    const isLogicalContinuation =
      parenDepth === 0 &&
      !inFunctionHeader &&
      leadingWordMatch !== null &&
      (leadingWordMatch[0] === 'and' || leadingWordMatch[0] === 'or');
    const suppressLayout = inFunctionHeader || parenDepth > 0 || isLogicalContinuation;

    if (isLogicalContinuation) {
      const continuedIndent = continuedLineIndent;
      if (continuedIndent !== null && col <= continuedIndent) {
        throw new Error(
          `continuation line starting with '${leadingWordMatch[0]}' must be indented more than the line it continues at line ${lineNum}, col ${col + 1}`,
        );
      }
      if (tokens.length > 0 && tokens[tokens.length - 1].type === 'NEWLINE') {
        tokens.pop();
      }
    } else if (!suppressLayout) {
      const indent = col;
      const currentIndent = indentStack[indentStack.length - 1];

      if (indent > currentIndent) {
        indentStack.push(indent);
        tokens.push({ type: 'INDENT', value: '', line: lineNum, col: 0 });
      } else if (indent < currentIndent) {
        while (indentStack.length > 1 && indentStack[indentStack.length - 1] > indent) {
          indentStack.pop();
          tokens.push({ type: 'DEDENT', value: '', line: lineNum, col: 0 });
        }
        if (indentStack[indentStack.length - 1] !== indent) {
          throw new Error(`Inconsistent indentation at line ${lineNum}`);
        }
      }
      continuedLineIndent = indent;
    }

    // Tokenize line content
    while (col < line.length) {
      // Skip inline whitespace
      if (line[col] === ' ' || line[col] === '\t') {
        col++;
        continue;
      }

      // Inline comment: ignore rest of line
      if (line[col] === '#') break;

      const startCol = col;

      // String literal
      if (line[col] === '"') {
        col++;
        let value = '';
        while (col < line.length && line[col] !== '"') {
          value += line[col++];
        }
        if (col >= line.length) {
          throw new Error(`Unterminated string literal at line ${lineNum}`);
        }
        col++; // consume closing quote
        tokens.push({ type: 'STRING', value, line: lineNum, col: startCol });
        continue;
      }

      // Number literal (digits, with optional `_` separator between digits)
      if (line[col] >= '0' && line[col] <= '9') {
        let value = '';
        while (col < line.length) {
          const c = line[col];
          if (c >= '0' && c <= '9') {
            value += c;
            col++;
          } else if (
            c === '_' &&
            value.length > 0 &&
            value[value.length - 1] !== '_' &&
            col + 1 < line.length &&
            line[col + 1] >= '0' && line[col + 1] <= '9'
          ) {
            // underscore separator: only between digits, no doubles
            col++;
          } else break;
        }
        tokens.push({ type: 'NUMBER', value, line: lineNum, col: startCol });
        continue;
      }

      // Operators: check ** before *
      if (line[col] === '*' && col + 1 < line.length && line[col + 1] === '*') {
        tokens.push({ type: 'OP', value: '**', line: lineNum, col: startCol });
        col += 2;
        continue;
      }
      if ('+-*/&'.includes(line[col])) {
        tokens.push({ type: 'OP', value: line[col], line: lineNum, col: startCol });
        col++;
        continue;
      }

      // Punctuation
      if (line[col] === '(') {
        tokens.push({ type: 'LPAREN', value: '(', line: lineNum, col: startCol });
        parenDepth++;
        col++;
        continue;
      }
      if (line[col] === ')') {
        tokens.push({ type: 'RPAREN', value: ')', line: lineNum, col: startCol });
        if (parenDepth > 0) parenDepth--;
        col++;
        continue;
      }
      if (line[col] === ',') {
        tokens.push({ type: 'COMMA', value: ',', line: lineNum, col: startCol });
        col++;
        continue;
      }

      // Identifiers, keywords, types
      if (/[a-zA-Z_]/.test(line[col])) {
        let value = '';
        while (col < line.length && /[a-zA-Z0-9_]/.test(line[col])) {
          value += line[col++];
        }
        let type: TokenType;
        if (KEYWORDS.has(value)) type = 'KEYWORD';
        else if (TYPES.has(value)) type = 'TYPE';
        else type = 'IDENT';
        tokens.push({ type, value, line: lineNum, col: startCol });
        if (type === 'KEYWORD') {
          if (value === 'function') {
            // Don't enter header mode for `end function` (closing keyword).
            const prev = tokens[tokens.length - 2];
            if (!(prev && prev.type === 'KEYWORD' && prev.value === 'end')) {
              inFunctionHeader = true;
            }
          } else if (value === 'is' && inFunctionHeader) {
            inFunctionHeader = false;
          }
        }
        continue;
      }

      throw new Error(`Unexpected character '${line[col]}' at line ${lineNum}, col ${col + 1}`);
    }

    if (!inFunctionHeader && parenDepth === 0) {
      tokens.push({ type: 'NEWLINE', value: '\n', line: lineNum, col: line.length });
    }
  }

  // Emit remaining DEDENTs
  while (indentStack.length > 1) {
    indentStack.pop();
    tokens.push({ type: 'DEDENT', value: '', line: lines.length, col: 0 });
  }

  tokens.push({ type: 'EOF', value: '', line: lines.length + 1, col: 0 });
  if (filename !== undefined) {
    for (const t of tokens) t.file = filename;
  }
  return tokens;
}
