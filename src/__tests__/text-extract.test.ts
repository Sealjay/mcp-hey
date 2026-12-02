import { describe, expect, test } from "bun:test"
import { clipMessageText, renderMessageText } from "../tools/text-extract"

function render(
  type: "text/plain" | "text/html",
  text: string,
  keepQuoted = true,
  maxChars = 4_000,
) {
  return renderMessageText({ type, text }, { keepQuoted, maxChars })
}

function embed(html: string): string {
  const attribute = html
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
  return `<iframe srcdoc="${attribute}"></iframe>`
}

describe("renderMessageText", () => {
  test("renders inert HTML and inline iframe text with readable breaks", () => {
    const html = [
      "<style>Mail layout</style>",
      "<p>Hi <b>team</b>,<br>see you Thursday.</p>",
      "<p hidden>Hidden preview</p>",
      "<script>Ignored script text</script>",
      '<iframe src="https://example.invalid/print">Fallback text</iframe>',
      embed("<p>The RSVP is due at five &amp; the venue is upstairs.</p>"),
    ].join("")
    expect(render("text/html", html)).toEqual({
      body: "Hi team,\nsee you Thursday.\n\nThe RSVP is due at five & the venue is upstairs.",
      truncated: false,
    })
  })

  test("separates adjacent table headings and cells", () => {
    const html =
      "<table><tr><th>Review</th><td>Tuesday at noon</td><td>Room 2</td></tr></table>"
    expect(render("text/html", html).body).toBe("Review Tuesday at noon Room 2")
  })

  test("preserves Unicode and literal markup in a plain part", () => {
    const text = "<div> is markup syntax\r\n👩‍💻 sees a café."
    expect(render("text/plain", text)).toEqual({
      body: "<div> is markup syntax\n👩‍💻 sees a café.",
      truncated: false,
    })
  })

  test("keeps quoted content by default and removes explicit trailing history only on request", () => {
    const plain =
      "Tuesday works.\n\nOn Monday Sam wrote:\n> Would Tuesday work?"
    expect(render("text/plain", plain).body).toBe(plain)
    expect(render("text/plain", plain, false).body).toBe("Tuesday works.")

    const html =
      '<p>Tuesday works.</p><blockquote>An authored quotation.</blockquote><div class="gmail_quote">Explicit prior history.</div>'
    expect(render("text/html", html, false).body).toBe(
      "Tuesday works.\n\nAn authored quotation.",
    )
  })

  test("retains ambiguous, non-trailing or quote-only material", () => {
    for (const text of [
      "> Quoted text with no attribution",
      "Respond inline:\nOn Monday Sam wrote:\n> Would Tuesday work?\nTuesday works.",
      "On Monday Sam wrote:\n> Would Tuesday work?",
    ]) {
      expect(render("text/plain", text, false).body).toBe(text)
    }

    const wrapper = '<div class="gmail_quote">Prior exchange</div>'
    expect(render("text/html", wrapper, false).body).toBe("Prior exchange")
    expect(render("text/html", `${wrapper}<p>My answer.</p>`, false).body).toBe(
      "Prior exchange\n\nMy answer.",
    )
  })

  test("handles incomplete markup and clips within a complete Unicode character", () => {
    expect(render("text/html", "<p>Incomplete closing markup").body).toBe(
      "Incomplete closing markup",
    )
    expect(clipMessageText("a😀b", 2)).toEqual({ body: "a", truncated: true })
    expect(clipMessageText("a😀b", 3)).toEqual({ body: "a😀", truncated: true })
  })

  test("skips HTML that exceeds the shared parsing budget", () => {
    expect(render("text/html", `<p>${"x".repeat(2_000_000)}</p>`)).toEqual({
      body: "",
      truncated: true,
    })

    const document = embed(`<p>${"x".repeat(1_050_000)}</p>`)
    expect(render("text/html", `<p>Available text.</p>${document}`)).toEqual({
      body: "Available text.",
      truncated: true,
    })
  })

  test("stops at the inline-document depth limit", () => {
    const allowed = embed(embed(embed("<p>Third inline document.</p>")))
    expect(render("text/html", allowed)).toEqual({
      body: "Third inline document.",
      truncated: false,
    })
    const tooDeep = `<p>Available text.</p>${embed(allowed)}`
    expect(render("text/html", tooDeep)).toEqual({
      body: "Available text.",
      truncated: true,
    })
  })

  test("bounds wide traversal and handles deep trees iteratively", () => {
    const wide = `<p>Available text.</p>${"<span></span>".repeat(50_000)}`
    expect(render("text/html", wide)).toEqual({
      body: "Available text.",
      truncated: true,
    })

    const deep = `${"<div>".repeat(10_000)}Deep text.${"</div>".repeat(10_000)}`
    expect(render("text/html", deep)).toEqual({
      body: "Deep text.",
      truncated: false,
    })
  })

  test("caps raw plain text before processing and treats blank text as valid", () => {
    const text = "x".repeat(1024 * 1024 + 1)
    expect(render("text/plain", text, true, text.length)).toEqual({
      body: text.slice(0, -1),
      truncated: true,
    })
    expect(render("text/plain", " \r\n ")).toEqual({
      body: "",
      truncated: false,
    })
  })
})
