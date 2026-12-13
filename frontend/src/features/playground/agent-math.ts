/// CSP 安全的纯 TypeScript 数学表达式求值器（零 `eval` / 零 `new Function`）。
///
/// 采用递归下降解析，支持四则运算、取模、幂运算（右结合 `^` / `**`）、括号、一元正负号、
/// 常量（`pi` / `e`）及常用函数（`sqrt`、`abs`、`round`、`floor`、`ceil`、`min`、`max`、
/// `pow`、`log`、`ln`、`log10`、`exp`、`sin`、`cos`、`tan`、`sum`、`avg`）。

const MAX_EXPR_LEN = 512
const MAX_TOKENS = 256
const MAX_DEPTH = 32

type Token =
  | { kind: 'num'; value: number }
  | { kind: 'id'; value: string }
  | { kind: 'op'; value: '+' | '-' | '*' | '/' | '%' | '^' }
  | { kind: 'lparen' }
  | { kind: 'rparen' }
  | { kind: 'comma' }

function tokenize(input: string): Token[] {
  if (input.length > MAX_EXPR_LEN) throw new Error('Expression too long (max 512 chars)')
  const out: Token[] = []
  let i = 0
  while (i < input.length) {
    const ch = input[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === ',' && out.length > 0 && out[out.length - 1].kind === 'num') {
      // Allow comma inside function arg lists; disallow ambiguous thousands separators by treating `,` strictly as arg separator.
      out.push({ kind: 'comma' })
      i++
      continue
    }
    if (/[0-9.]/.test(ch)) {
      const start = i
      while (i < input.length && /[0-9._]/.test(input[i])) i++
      if (i < input.length && (input[i] === 'e' || input[i] === 'E')) {
        i++
        if (i < input.length && (input[i] === '+' || input[i] === '-')) i++
        while (i < input.length && /[0-9]/.test(input[i])) i++
      }
      const raw = input.slice(start, i).replaceAll('_', '')
      const num = Number(raw)
      if (!Number.isFinite(num)) throw new Error(`Invalid number: ${raw}`)
      out.push({ kind: 'num', value: num })
    } else if (/[A-Za-z_]/.test(ch)) {
      const start = i
      while (i < input.length && /[A-Za-z0-9_]/.test(input[i])) i++
      out.push({ kind: 'id', value: input.slice(start, i).toLowerCase() })
    } else if (ch === '*' && input[i + 1] === '*') {
      out.push({ kind: 'op', value: '^' })
      i += 2
    } else if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === '^') {
      out.push({ kind: 'op', value: ch })
      i++
    } else if (ch === '(') {
      out.push({ kind: 'lparen' })
      i++
    } else if (ch === ')') {
      out.push({ kind: 'rparen' })
      i++
    } else if (ch === ',') {
      out.push({ kind: 'comma' })
      i++
    } else {
      throw new Error(`Unexpected character: ${ch}`)
    }
    if (out.length > MAX_TOKENS) throw new Error('Expression too complex')
  }
  return out
}

function callFn(name: string, args: number[]): number {
  const need = (n: number) => {
    if (args.length !== n) throw new Error(`${name}() expects ${n} argument(s)`)
  }
  const needMin = (n: number) => {
    if (args.length < n) throw new Error(`${name}() expects at least ${n} argument(s)`)
  }
  switch (name) {
    case 'sqrt':
      need(1)
      return Math.sqrt(args[0])
    case 'abs':
      need(1)
      return Math.abs(args[0])
    case 'round':
      if (args.length === 1) return Math.round(args[0])
      if (args.length === 2) {
        const factor = 10 ** Math.min(Math.max(Math.trunc(args[1]), 0), 12)
        return Math.round(args[0] * factor) / factor
      }
      throw new Error('round() expects 1 or 2 arguments')
    case 'floor':
      need(1)
      return Math.floor(args[0])
    case 'ceil':
      need(1)
      return Math.ceil(args[0])
    case 'ln':
    case 'log':
      if (args.length === 1) return Math.log(args[0])
      if (args.length === 2) return Math.log(args[0]) / Math.log(args[1])
      throw new Error(`${name}() expects 1 or 2 arguments`)
    case 'log10':
      need(1)
      return Math.log10(args[0])
    case 'log2':
      need(1)
      return Math.log2(args[0])
    case 'exp':
      need(1)
      return Math.exp(args[0])
    case 'sin':
      need(1)
      return Math.sin(args[0])
    case 'cos':
      need(1)
      return Math.cos(args[0])
    case 'tan':
      need(1)
      return Math.tan(args[0])
    case 'pow':
      need(2)
      return args[0] ** args[1]
    case 'min':
      needMin(1)
      return Math.min(...args)
    case 'max':
      needMin(1)
      return Math.max(...args)
    case 'sum':
      needMin(1)
      return args.reduce((a, b) => a + b, 0)
    case 'avg':
      needMin(1)
      return args.reduce((a, b) => a + b, 0) / args.length
    default:
      throw new Error(`Unknown function: ${name}`)
  }
}

export function evaluateMath(expression: string): number {
  const tokens = tokenize(expression.trim())
  if (tokens.length === 0) throw new Error('Empty expression')
  let pos = 0

  const peek = () => tokens[pos]
  const next = () => tokens[pos++]

  const parseAdd = (depth: number): number => {
    if (depth > MAX_DEPTH) throw new Error('Expression nesting too deep')
    let left = parseMul(depth + 1)
    while (true) {
      const tok = peek()
      if (tok?.kind === 'op' && (tok.value === '+' || tok.value === '-')) {
        next()
        const right = parseMul(depth + 1)
        left = tok.value === '+' ? left + right : left - right
      } else {
        return left
      }
    }
  }

  const parseMul = (depth: number): number => {
    let left = parsePow(depth + 1)
    while (true) {
      const tok = peek()
      if (tok?.kind === 'op' && (tok.value === '*' || tok.value === '/' || tok.value === '%')) {
        next()
        const right = parsePow(depth + 1)
        if ((tok.value === '/' || tok.value === '%') && right === 0) {
          throw new Error('Division by zero')
        }
        left = tok.value === '*' ? left * right : tok.value === '/' ? left / right : left % right
      } else {
        return left
      }
    }
  }

  const parsePow = (depth: number): number => {
    const base = parseUnary(depth + 1)
    const tok = peek()
    if (tok?.kind === 'op' && tok.value === '^') {
      next()
      return base ** parsePow(depth + 1)
    }
    return base
  }

  const parseUnary = (depth: number): number => {
    const tok = peek()
    if (tok?.kind === 'op' && (tok.value === '+' || tok.value === '-')) {
      next()
      const val = parseUnary(depth + 1)
      return tok.value === '-' ? -val : val
    }
    return parsePrimary(depth + 1)
  }

  const parsePrimary = (depth: number): number => {
    if (depth > MAX_DEPTH) throw new Error('Expression nesting too deep')
    const tok = next()
    if (!tok) throw new Error('Unexpected end of expression')
    if (tok.kind === 'num') return tok.value
    if (tok.kind === 'lparen') {
      const val = parseAdd(depth + 1)
      if (next()?.kind !== 'rparen') throw new Error('Missing closing parenthesis')
      return val
    }
    if (tok.kind === 'id') {
      if (peek()?.kind === 'lparen') {
        next()
        const args: number[] = []
        if (peek()?.kind !== 'rparen') {
          while (true) {
            args.push(parseAdd(depth + 1))
            if (peek()?.kind === 'comma') {
              next()
            } else {
              break
            }
          }
        }
        if (next()?.kind !== 'rparen') throw new Error(`Missing closing parenthesis in ${tok.value}()`)
        return callFn(tok.value, args)
      }
      if (tok.value === 'pi') return Math.PI
      if (tok.value === 'e') return Math.E
      throw new Error(`Unknown identifier: ${tok.value}`)
    }
    throw new Error('Unexpected token')
  }

  const result = parseAdd(0)
  if (pos !== tokens.length) throw new Error('Unexpected trailing tokens')
  if (!Number.isFinite(result)) throw new Error('Result is not a finite number')
  return result
}
