import { type HTMLElement, type Node, NodeType, parse } from "node-html-parser"

// Adapted from @michalhron's readable-thread work in Sealjay/mcp-hey#22.
const MAX_PLAIN_SOURCE_CHARS = 1024 * 1024
const MAX_HTML_SOURCE_CHARS = 2_000_000
const MAX_INLINE_DOCUMENT_DEPTH = 3
const MAX_NODE_VISITS = 50_000

const HIDDEN_TAGS = new Set([
  "head",
  "link",
  "meta",
  "noscript",
  "script",
  "style",
  "template",
  "title",
])
const BLOCK_TAGS = new Set(
  "address article aside blockquote dd div dl dt footer h1 h2 h3 h4 h5 h6 header li main ol p pre section table tr ul".split(
    " ",
  ),
)
const REPLY_WRAPPER =
  /(?:^|\s)(?:gmail_quote|yahoo_quoted|protonmail_quote)(?:\s|$)/
const REPLY_ATTRIBUTION =
  /^(?:On\b.{1,300}\bwrote|Op\b.{1,300}\bschreef\b.{0,80}):$/i

interface RenderedText {
  body: string
  truncated: boolean
}

interface Frame {
  children: readonly Node[]
  next: number
  depth: number
  quoted: boolean
  block: boolean
}

export function clipMessageText(body: string, maxChars: number): RenderedText {
  if (body.length <= maxChars) return { body, truncated: false }

  let end = maxChars
  const before = body.charCodeAt(end - 1)
  const after = body.charCodeAt(end)
  if (
    before >= 0xd800 &&
    before <= 0xdbff &&
    after >= 0xdc00 &&
    after <= 0xdfff
  ) {
    end--
  }

  return { body: body.slice(0, end).trimEnd(), truncated: true }
}

function removeTrailingReply(body: string): string {
  const lines = body.split("\n")
  let index = lines.length - 1
  let hasQuotedLine = false

  while (index >= 0) {
    const line = lines[index].trim()
    if (line.startsWith(">")) hasQuotedLine = true
    else if (line) break
    index--
  }

  if (
    index < 1 ||
    !hasQuotedLine ||
    !REPLY_ATTRIBUTION.test(lines[index].trim())
  ) {
    return body
  }
  return lines.slice(0, index).join("\n").trimEnd() || body
}

function renderHtml(html: string, keepQuoted: boolean): RenderedText {
  const frames: Frame[] = []
  const chunks: string[] = []
  let sourceChars = 0
  let visits = 0
  let truncated = false
  let quoteStart = -1
  let hasUnquotedText = false

  function pushDocument(
    source: string,
    depth: number,
    quoted: boolean,
  ): boolean {
    if (
      depth > MAX_INLINE_DOCUMENT_DEPTH ||
      source.length > MAX_HTML_SOURCE_CHARS - sourceChars
    ) {
      truncated = true
      return false
    }

    sourceChars += source.length
    try {
      frames.push({
        children: parse(source).childNodes,
        next: 0,
        depth,
        quoted,
        block: true,
      })
      return true
    } catch {
      truncated = true
      return false
    }
  }

  function append(value: string, quoted: boolean): void {
    if (value.trim()) {
      if (quoted) {
        if (quoteStart < 0) quoteStart = chunks.length
      } else {
        hasUnquotedText = true
        quoteStart = -1
      }
    }
    chunks.push(value)
  }

  pushDocument(html, 0, false)
  while (frames.length) {
    const frame = frames[frames.length - 1]
    if (frame.next === frame.children.length) {
      if (frame.block) append("\n", frame.quoted)
      frames.pop()
      continue
    }
    if (visits === MAX_NODE_VISITS) {
      truncated = true
      break
    }

    visits++
    const node = frame.children[frame.next++]
    if (node.nodeType === NodeType.TEXT_NODE) {
      append(node.text.replace(/[ \t\r\n\f]+/g, " "), frame.quoted)
      continue
    }
    if (node.nodeType !== NodeType.ELEMENT_NODE) continue

    const element = node as HTMLElement
    const tag = element.rawTagName?.toLowerCase() ?? ""
    if (
      HIDDEN_TAGS.has(tag) ||
      element.hasAttribute("hidden") ||
      /(?:^|;)\s*display\s*:\s*none\b/i.test(
        element.getAttribute("style") ?? "",
      )
    ) {
      continue
    }

    const quoted =
      frame.quoted ||
      (!keepQuoted && REPLY_WRAPPER.test(element.getAttribute("class") ?? ""))
    if (tag === "br") {
      append("\n", quoted)
    } else if (tag === "iframe") {
      const source = element.getAttribute("srcdoc")
      if (source && pushDocument(source, frame.depth + 1, quoted))
        append("\n", quoted)
    } else {
      const block = BLOCK_TAGS.has(tag)
      if (block) append("\n", quoted)
      else if (tag === "td" || tag === "th") append(" ", quoted)
      frames.push({
        children: element.childNodes,
        next: 0,
        depth: frame.depth,
        quoted,
        block,
      })
    }
  }

  if (!truncated && quoteStart >= 0 && hasUnquotedText)
    chunks.length = quoteStart
  const body = chunks
    .join("")
    .replace(/ +/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  return { body, truncated }
}

export function renderMessageText(
  source: { type: "text/plain" | "text/html"; text: string },
  options: { keepQuoted: boolean; maxChars: number },
): RenderedText {
  const rendered =
    source.type === "text/html"
      ? renderHtml(source.text, options.keepQuoted)
      : clipMessageText(source.text, MAX_PLAIN_SOURCE_CHARS)
  const text = rendered.body.replace(/\r\n?/g, "\n").trim()
  const body =
    options.keepQuoted || rendered.truncated ? text : removeTrailingReply(text)
  const clipped = clipMessageText(body, options.maxChars)
  return {
    body: clipped.body,
    truncated: rendered.truncated || clipped.truncated,
  }
}
