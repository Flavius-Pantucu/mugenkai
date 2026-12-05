/**
 * Parses a JavaScript *literal* (objects, arrays, strings, numbers, true/false/null, undefined / void 0)
 * without executing it. Used for payloads scraped from third-party pages, which must never reach
 * eval / new Function: a compromised upstream would otherwise run code on our server.
 * Anything that is not a plain literal (calls, identifiers, template strings) throws.
 */
export function parseJsLiteral(src: string): unknown {
  let i = 0;

  const fail = (msg: string): never => {
    throw new SyntaxError(`parseJsLiteral: ${msg} at ${i}`);
  };
  const ws = () => {
    while (i < src.length && /\s/.test(src[i])) i++;
  };
  const eat = (word: string) => {
    if (src.startsWith(word, i) && !/[\w$]/.test(src[i + word.length] ?? "")) {
      i += word.length;
      return true;
    }
    return false;
  };

  function string(): string {
    const quote = src[i];
    let j = i + 1;
    let raw = "";
    while (j < src.length && src[j] !== quote) {
      if (src[j] === "\\") {
        raw += src[j + 1] === "'" ? "'" : src[j] + (src[j + 1] ?? "");
        j += 2;
      } else {
        raw += src[j] === '"' ? '\\"' : src[j];
        j++;
      }
    }
    if (j >= src.length) fail("unterminated string");
    i = j + 1;
    return JSON.parse(`"${raw}"`);
  }

  function key(): string {
    ws();
    if (src[i] === '"' || src[i] === "'") return string();
    const m = /^(?:[A-Za-z_$][\w$]*|\d+)/.exec(src.slice(i));
    if (!m) return fail("bad key");
    i += m[0].length;
    return m[0];
  }

  function value(): unknown {
    ws();
    const c = src[i];
    if (c === "{") {
      i++;
      const out: Record<string, unknown> = {};
      ws();
      while (src[i] !== "}") {
        const k = key();
        ws();
        if (src[i++] !== ":") fail("expected ':'");
        out[k] = value();
        ws();
        if (src[i] === ",") i++, ws();
        else if (src[i] !== "}") fail("expected ',' or '}'");
      }
      i++;
      return out;
    }
    if (c === "[") {
      i++;
      const out: unknown[] = [];
      ws();
      while (src[i] !== "]") {
        out.push(value());
        ws();
        if (src[i] === ",") i++, ws();
        else if (src[i] !== "]") fail("expected ',' or ']'");
      }
      i++;
      return out;
    }
    if (c === '"' || c === "'") return string();
    const num = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      i += num[0].length;
      return Number(num[0]);
    }
    if (eat("true")) return true;
    if (eat("false")) return false;
    if (eat("null")) return null;
    if (eat("undefined")) return undefined;
    if (eat("void")) {
      ws();
      if (!eat("0")) fail("only 'void 0' is allowed");
      return undefined;
    }
    return fail(`unexpected '${c}'`);
  }

  const result = value();
  ws();
  if (i !== src.length) fail("trailing input");
  return result;
}
