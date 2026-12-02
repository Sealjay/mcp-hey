import { describe, expect, test } from "bun:test"
import {
  __testing,
  decodeDisplayHeader,
  parseMessageSource,
} from "../tools/attachments"

const {
  parseHeaders,
  walkMultipart,
  base64ToBytes,
  quotedPrintableToBytes,
  isAttachmentPart,
  deriveFilename,
  sanitiseFilename,
  parseIcs,
  parseIcsDate,
  pureMime,
} = __testing

const SIMPLE_MULTIPART = [
  "From: sender@example.com",
  "Subject: Test",
  'Content-Type: multipart/mixed; boundary="BOUNDARY"',
  "",
  "preamble",
  "--BOUNDARY",
  "Content-Type: text/plain",
  "Content-Transfer-Encoding: 7bit",
  "",
  "Hello world.",
  "--BOUNDARY",
  'Content-Type: image/png; name="logo.png"',
  "Content-Transfer-Encoding: base64",
  'Content-Disposition: attachment; filename="logo.png"',
  "",
  // "PNG" prefix encoded in base64
  "iVBORw0KGgo=",
  "--BOUNDARY--",
  "",
].join("\r\n")

const ICS_MULTIPART = [
  "From: organiser@example.com",
  "Subject: Invite",
  'Content-Type: multipart/alternative; boundary="ALT"',
  "",
  "--ALT",
  'Content-Type: text/plain; charset="utf-8"',
  "",
  "You're invited!",
  "--ALT",
  'Content-Type: text/calendar; method=REQUEST; charset="utf-8"',
  "Content-Transfer-Encoding: 7bit",
  "",
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VEVENT",
  "SUMMARY:Lunch with Chris",
  "DTSTART:20260513T120000Z",
  "DTEND:20260513T130000Z",
  "LOCATION:Food at 52",
  "ORGANIZER:mailto:organiser@example.com",
  "ATTENDEE;CN=Chris:mailto:chris@example.com",
  "ATTENDEE:mailto:guest@example.com",
  "END:VEVENT",
  "END:VCALENDAR",
  "--ALT--",
  "",
].join("\r\n")

describe("parseHeaders", () => {
  test("lower-cases keys and trims values", () => {
    const headers = parseHeaders(
      "Content-Type: text/plain\r\nX-Custom: foo\r\n",
    )
    expect(headers["content-type"]).toBe("text/plain")
    expect(headers["x-custom"]).toBe("foo")
  })

  test("folds continuation lines", () => {
    const headers = parseHeaders(
      'Content-Type: multipart/mixed;\r\n boundary="BOUNDARY"',
    )
    expect(headers["content-type"]).toBe('multipart/mixed; boundary="BOUNDARY"')
  })
})

describe("base64ToBytes / quotedPrintableToBytes", () => {
  test("decodes base64 with whitespace", () => {
    const bytes = base64ToBytes("SGVsbG8s\nIHdvcmxkIQ==")
    expect(new TextDecoder().decode(bytes)).toBe("Hello, world!")
  })

  test("decodes quoted-printable with soft breaks", () => {
    const bytes = quotedPrintableToBytes("Hello,=\r\n =E2=98=83=\r\n end")
    expect(new TextDecoder().decode(bytes)).toBe("Hello, ☃ end")
  })
})

describe("walkMultipart", () => {
  test("emits leaf parts and skips multipart wrappers", () => {
    const parts = walkMultipart(SIMPLE_MULTIPART)
    expect(parts).toHaveLength(2)
    expect(parts[0].headers["content-type"]).toBe("text/plain")
    expect(parts[0].text).toContain("Hello world.")
    expect(parts[1].headers["content-disposition"]).toContain("attachment")
    expect(parts[1].decoded.byteLength).toBe(8) // 8 bytes of decoded PNG header
  })

  test("descends into nested multipart blocks", () => {
    const nested = [
      "From: a@b.com",
      'Content-Type: multipart/mixed; boundary="OUTER"',
      "",
      "--OUTER",
      'Content-Type: multipart/alternative; boundary="INNER"',
      "",
      "--INNER",
      "Content-Type: text/plain",
      "",
      "alt-text",
      "--INNER",
      "Content-Type: text/html",
      "",
      "<p>html</p>",
      "--INNER--",
      "--OUTER--",
      "",
    ].join("\r\n")
    const parts = walkMultipart(nested)
    expect(parts).toHaveLength(2)
    expect(parts[0].text).toContain("alt-text")
    expect(parts[1].text).toContain("<p>html</p>")
  })
})

describe("isAttachmentPart", () => {
  test("flags Content-Disposition: attachment", () => {
    const part = walkMultipart(SIMPLE_MULTIPART)[1]
    expect(isAttachmentPart(part)).toBe(true)
  })

  test("flags text/calendar even when inline", () => {
    const part = walkMultipart(ICS_MULTIPART)[1]
    expect(isAttachmentPart(part)).toBe(true)
  })

  test("treats plain text/plain bodies as non-attachment", () => {
    const part = walkMultipart(SIMPLE_MULTIPART)[0]
    expect(isAttachmentPart(part)).toBe(false)
  })
})

describe("deriveFilename / sanitiseFilename", () => {
  test("uses Content-Disposition filename when present", () => {
    const part = walkMultipart(SIMPLE_MULTIPART)[1]
    expect(deriveFilename(part, 1)).toBe("logo.png")
  })

  test("defaults calendar parts to invite.ics", () => {
    const part = walkMultipart(ICS_MULTIPART)[1]
    expect(deriveFilename(part, 1)).toBe("invite.ics")
  })

  test("strips path components", () => {
    expect(sanitiseFilename("/etc/passwd")).toBe("passwd")
    expect(sanitiseFilename("..\\windows\\system32\\evil.exe")).toBe("evil.exe")
  })

  test("replaces forbidden characters", () => {
    expect(sanitiseFilename("inv*alid?:name.txt")).toContain("_")
  })
})

describe("pureMime", () => {
  test("strips parameters and lower-cases", () => {
    expect(pureMime("Text/Calendar; method=REQUEST")).toBe("text/calendar")
    expect(pureMime(undefined)).toBe("application/octet-stream")
  })
})

describe("parseIcs", () => {
  test("extracts SUMMARY, DTSTART, DTEND, LOCATION, ORGANIZER, ATTENDEE", () => {
    const part = walkMultipart(ICS_MULTIPART)[1]
    const result = parseIcs(part.text)
    expect(result.title).toBe("Lunch with Chris")
    expect(result.start).toBe("2026-05-13T12:00:00Z")
    expect(result.end).toBe("2026-05-13T13:00:00Z")
    expect(result.location).toBe("Food at 52")
    expect(result.organizer).toBe("organiser@example.com")
    expect(result.attendees).toEqual(["chris@example.com", "guest@example.com"])
  })

  test("unfolds continuation lines and unescapes text", () => {
    // Per RFC 5545 §3.1, only the CRLF + leading whitespace marker is
    // removed during unfolding. Any other whitespace is preserved verbatim,
    // so "SUMMARY:Long" + " meeting..." becomes "Long meeting...".
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "SUMMARY:Long",
      "  meeting\\, with\\; details",
      "DTSTART:20260101T090000",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n")
    const result = parseIcs(ics)
    expect(result.title).toBe("Long meeting, with; details")
    expect(result.start).toBe("2026-01-01T09:00:00")
  })

  test("returns no event when there is no VEVENT", () => {
    const result = parseIcs("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n")
    expect(result.title).toBeUndefined()
    expect(result.attendees).toEqual([])
  })
})

describe("parseIcsDate", () => {
  test("supports UTC, floating, and date-only forms", () => {
    expect(parseIcsDate("20260513T140000Z")).toBe("2026-05-13T14:00:00Z")
    expect(parseIcsDate("20260513T140000")).toBe("2026-05-13T14:00:00")
    expect(parseIcsDate("20260513")).toBe("2026-05-13")
    expect(parseIcsDate("garbage")).toBe("garbage")
  })
})

describe("bounded raw message parsing", () => {
  test("decodes transfer-encoded text in its declared charset", () => {
    const message = [
      "Subject: Meeting",
      'Content-Type: text/plain; charset="iso-8859-1"',
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Caf=E9 meeting",
    ].join("\r\n")
    expect(parseMessageSource(message).body).toBe("Café meeting")
  })

  test("limits MIME blocks and nesting", () => {
    const leaf = "Content-Type: text/plain\n\nAgenda"
    const boundary = "normal-parts"
    const tooManyParts = [
      'Content-Type: multipart/mixed; boundary="normal-parts"',
      "",
      ...Array.from({ length: 257 }, () => `--${boundary}\n${leaf}`),
      `--${boundary}--`,
    ].join("\n")
    expect(() => walkMultipart(tooManyParts)).toThrow("part limits")

    const deeplyNested = Array.from({ length: 14 }, (_, index) =>
      String(index),
    ).reduce(
      (part, boundary) =>
        [
          `Content-Type: multipart/mixed; boundary="nested-${boundary}"`,
          "",
          `--nested-${boundary}`,
          part,
          `--nested-${boundary}--`,
        ].join("\n"),
      leaf,
    )
    expect(() => walkMultipart(deeplyNested)).toThrow("part limits")
  })
})

describe("readable message body selection", () => {
  test.each(["\r\n", "\n"])(
    "reads an ordinary headerless multipart child with line ending %j",
    (newline) => {
      const body = ["Meeting notes", "", "Bring the agenda."].join(newline)
      const message = [
        "Subject: Agenda",
        'Content-Type: multipart/mixed; boundary="fixture"',
        "",
        "--fixture",
        "",
        body,
        "--fixture--",
      ].join(newline)

      expect(
        parseMessageSource(message, { readableText: true }).readableBody,
      ).toEqual({ type: "text/plain", text: body })
      expect(parseMessageSource(message).body).toBe(body)
    },
  )

  test("preserves a blank headerless multipart child", () => {
    const message = [
      'Content-Type: multipart/mixed; boundary="fixture"',
      "",
      "--fixture",
      "",
      "",
      "--fixture--",
    ].join("\r\n")

    const result = parseMessageSource(message, { readableText: true })
    expect(result.body).toBe("")
    expect(result).not.toHaveProperty("readableBody")
  })

  test("defaults untyped digest children to embedded email and respects an explicit type", () => {
    const message = [
      'Content-Type: multipart/digest; boundary="digest"',
      "",
      "--digest",
      "",
      "Subject: First message",
      "",
      "Embedded message body",
      "--digest",
      "Content-Disposition: attachment; filename=notes.eml",
      "",
      "Subject: Second message",
      "",
      "Attached message body",
      "--digest",
      "Content-Type: text/plain",
      "",
      "Digest cover note",
      "--digest--",
    ].join("\r\n")

    const result = parseMessageSource(message, { readableText: true })
    expect(result.readableBody).toEqual({
      type: "text/plain",
      text: "Digest cover note",
    })
    expect(result.attachments).toEqual([
      expect.objectContaining({
        id: "part-1",
        mime: "message/rfc822",
        filename: "notes.eml",
      }),
    ])
    expect(parseMessageSource(message).body).toBe("Digest cover note")
  })

  test("prefers usable plain text within an alternative and preserves attachment IDs", () => {
    const message = [
      "Subject: Meeting",
      'Content-Type: multipart/alternative; boundary="MixedCase"',
      "",
      "This is the preamble.",
      "--MixedCase",
      "Content-Type: text/html",
      "",
      "<p>Alternate meeting details</p>",
      "--MixedCase",
      'Content-Type: text/plain; charset="iso-8859-1"',
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Caf=E9 meeting",
      "--MixedCase",
      "Content-Type: text/plain",
      'Content-Disposition: attachment; filename="notes.txt"',
      "",
      "Notes attachment",
      "--MixedCase--",
      "This is the epilogue.",
    ].join("\r\n")

    const legacy = parseMessageSource(message)
    const readable = parseMessageSource(message, { readableText: true })
    expect(readable.readableBody).toEqual({
      type: "text/plain",
      text: "Café meeting",
    })
    expect(readable.attachments).toEqual(legacy.attachments)
    expect(readable.attachments[0]?.id).toBe("part-1")
    expect(legacy).not.toHaveProperty("readableBody")
  })

  test("uses the first usable part in a mixed container", () => {
    const message = [
      "Subject: Meeting",
      'Content-Type: multipart/mixed; boundary="mixed"',
      "",
      "--mixed",
      "Content-Type: text/html",
      "",
      "<p>Meeting details</p>",
      "--mixed",
      "Content-Type: text/plain",
      "",
      "Additional notes",
      "--mixed--",
    ].join("\n")

    expect(
      parseMessageSource(message, { readableText: true }).readableBody,
    ).toEqual({
      type: "text/html",
      text: "<p>Meeting details</p>",
    })
    expect(parseMessageSource(message).body).toBe("Additional notes")
  })

  test("falls back to HTML when the plain alternative is blank", () => {
    const message = [
      "Subject: Meeting",
      'Content-Type: multipart/alternative; boundary="alt"',
      "",
      "--alt",
      "Content-Type: text/plain",
      "",
      " ",
      "--alt",
      "Content-Type: text/html",
      "",
      "<p>Meeting details</p>",
      "--alt--",
    ].join("\n")

    expect(
      parseMessageSource(message, { readableText: true }).readableBody,
    ).toEqual({
      type: "text/html",
      text: "<p>Meeting details</p>",
    })
  })

  test("selects the related root by Content-ID, or the first child when start is absent", () => {
    const message = [
      "Subject: Meeting",
      'Content-Type: multipart/related; boundary="related"; start="<body@example.com>"',
      "",
      "--related",
      "Content-Type: text/plain",
      "Content-ID: <resource@example.com>",
      "",
      "Resource text",
      "--related",
      "Content-Type: text/html",
      "Content-ID: <body@example.com>",
      "",
      "<p>Meeting details</p>",
      "--related--",
    ].join("\n")

    expect(
      parseMessageSource(message, { readableText: true }).readableBody,
    ).toEqual({
      type: "text/html",
      text: "<p>Meeting details</p>",
    })
    expect(
      parseMessageSource(message.replace('; start="<body@example.com>"', ""), {
        readableText: true,
      }).readableBody,
    ).toEqual({
      type: "text/plain",
      text: "Resource text",
    })
  })

  test.each([
    "Content-Type: multipart/mixed\n\nMissing boundary header",
    'Content-Type: multipart/mixed; boundary="boundary"\n\nPreamble only',
    'Content-Type: multipart/mixed; boundary="boundary"\n\n--boundary--',
    'Content-Type: multipart/mixed; boundary="boundary"\n\n--boundary\nIncomplete part\n--boundary--',
    'Content-Type: multipart/mixed; boundary="boundary"\n\n--boundary\nContent-Type: multipart/alternative; boundary="inner"\n\nPreamble only\n--boundary--',
  ])(
    "rejects unreadable multipart sources only in readable mode",
    (message) => {
      expect(() => parseMessageSource(message, { readableText: true })).toThrow(
        "Malformed HEY message source",
      )
      expect(parseMessageSource(message).body).toBe("")
    },
  )

  test("preserves a valid empty message", () => {
    const source = "Subject: Empty reply\r\nContent-Type: text/plain\r\n\r\n"
    expect(
      parseMessageSource(source, { readableText: true }),
    ).not.toHaveProperty("readableBody")
  })

  test("distinguishes a valid attachment-only message from a malformed source", () => {
    const source = [
      "Subject: Meeting invite",
      "Content-Type: text/calendar",
      "",
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "SUMMARY:Meeting",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\n")
    const readable = parseMessageSource(source, { readableText: true })
    expect(readable).not.toHaveProperty("readableBody")
    expect(readable.calendar_invites[0]).toMatchObject({
      id: "part-1",
      summary: "Meeting",
    })
    expect(() =>
      parseMessageSource("Subject: Incomplete", { readableText: true }),
    ).toThrow("Malformed HEY message source")
  })
})

describe("decodeDisplayHeader", () => {
  test("decodes declared charsets and joins adjacent encoded words", () => {
    expect(
      decodeDisplayHeader("Notes =?iso-8859-1?Q?Caf=E9?= \t=?utf-8?B?4piV?="),
    ).toBe("Notes Café☕")
  })

  test("preserves unsupported charsets, malformed words and ordinary text", () => {
    const input =
      "Agenda =?utf-8?Q?broken=XY?= =?unsupported?B?SGV5?= =?utf-8?B?1A==?= ordinary"
    expect(decodeDisplayHeader(input)).toBe(input)
    expect(decodeDisplayHeader("richard@example.com")).toBe(
      "richard@example.com",
    )
    expect(decodeDisplayHeader("Unseparated=?utf-8?Q?word?=")).toBe(
      "Unseparated=?utf-8?Q?word?=",
    )
  })
})
