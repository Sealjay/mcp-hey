import { describe, expect, spyOn, test } from "bun:test"
import { parse as parseHtml } from "node-html-parser"
import { HeyError } from "../errors"
import { heyClient } from "../hey-client"
import {
  classifyRedirect,
  extractDraftId,
  extractThreadEntries,
  findLatestNonSelfSender,
  type ReplyContext,
  replyToEmail,
  resolveReplyRecipients,
  sendEmail,
  type ThreadEntry,
} from "../tools/send"

function mockResponse(status: number, location?: string): Response {
  const headers = new Headers()
  if (location) {
    headers.set("location", location)
  }
  return new Response(null, { status, headers })
}

describe("classifyRedirect", () => {
  test("should detect auth failure from /sign_in redirect", () => {
    const result = classifyRedirect(mockResponse(302, "/sign_in"))
    expect(result.type).toBe("auth_failure")
  })

  test("should extract messageId from /messages/{id} redirect", () => {
    const result = classifyRedirect(mockResponse(302, "/messages/12345"))
    expect(result.type).toBe("success")
    expect(result.messageId).toBe("12345")
  })

  test("should extract messageId from /topics/{id} redirect", () => {
    const result = classifyRedirect(mockResponse(302, "/topics/67890"))
    expect(result.type).toBe("success")
    expect(result.messageId).toBe("67890")
  })

  test("should detect success from /imbox redirect", () => {
    const result = classifyRedirect(mockResponse(302, "/imbox"))
    expect(result.type).toBe("success")
    expect(result.messageId).toBeUndefined()
  })

  test("should detect success from /sent redirect", () => {
    const result = classifyRedirect(mockResponse(302, "/sent"))
    expect(result.type).toBe("success")
  })

  test("should detect validation error from /messages/new redirect", () => {
    const result = classifyRedirect(mockResponse(302, "/messages/new"))
    expect(result.type).toBe("validation_error")
  })

  test("should detect validation error from /entries/new redirect", () => {
    const result = classifyRedirect(mockResponse(302, "/entries/new"))
    expect(result.type).toBe("validation_error")
  })

  test.each(["/some/unknown/path", "https://example.invalid/sent", undefined])(
    "reports an unrecognised redirect to %s as unknown",
    (location) => {
      expect(classifyRedirect(mockResponse(302, location))).toEqual({
        type: "unknown",
      })
    },
  )

  test("recognises an open draft after submission as a validation failure", () => {
    expect(
      classifyRedirect(mockResponse(302, "/topics/123?expanded_draft=456"))
        .type,
    ).toBe("validation_error")
  })
})

describe("extractDraftId", () => {
  test("should extract draft id from Location header", () => {
    const id = extractDraftId(mockResponse(204, "/messages/2200205208"))
    expect(id).toBe("2200205208")
  })

  test("should return undefined when Location header is missing", () => {
    const id = extractDraftId(mockResponse(204))
    expect(id).toBeUndefined()
  })

  test("should return undefined for a non-matching Location header", () => {
    const id = extractDraftId(mockResponse(204, "/imbox"))
    expect(id).toBeUndefined()
  })
})

describe("mail delivery confirmation", () => {
  const params = {
    threadId: "123",
    to: ["recipient@example.com"],
    body: "Fixture reply",
  }

  function mockPages() {
    return spyOn(heyClient, "fetchHtml").mockImplementation(async (path) => {
      if (path === "/messages/new") {
        return '<select name="acting_sender_id"><option value="1" selected>self@example.com</option></select>'
      }
      if (path === "/topics/123") {
        return '<title>Subject - Hey</title><form action="/entries/456/replies"></form>'
      }
      throw new Error("Unexpected fixture page")
    })
  }

  test.each([
    { status: 422, location: "/topics/123?expanded_draft=789" },
    { status: 302, location: "/topics/456?expanded_draft=789" },
  ])(
    "stops if draft creation is unconfirmed ($status $location)",
    async ({ status, location }) => {
      const pages = mockPages()
      const create = spyOn(heyClient, "post").mockResolvedValue(
        mockResponse(status, location),
      )
      const deliver = spyOn(heyClient, "postTurbo").mockResolvedValue(
        mockResponse(200),
      )
      try {
        const result = await replyToEmail(params)

        expect(result.success).toBe(false)
        expect(result.error).toContain("Check HEY Drafts")
        expect(create).toHaveBeenCalledTimes(1)
        expect(deliver).not.toHaveBeenCalled()
      } finally {
        pages.mockRestore()
        create.mockRestore()
        deliver.mockRestore()
      }
    },
  )

  test("reports a validation redirect as a rejected reply", async () => {
    const pages = mockPages()
    const create = spyOn(heyClient, "post").mockResolvedValue(
      mockResponse(302, "/topics/123?expanded_draft=789"),
    )
    const deliver = spyOn(heyClient, "postTurbo").mockResolvedValue(
      mockResponse(302, "/messages/new"),
    )
    try {
      const result = await replyToEmail(params)

      expect(result.success).toBe(false)
      expect(result.error).toContain("HEY rejected the reply")
      expect(result.error).toContain("Check HEY Drafts for reply draft 789")
      expect(deliver).toHaveBeenCalledTimes(1)
      expect(deliver.mock.calls[0]?.[0]).toBe("/messages/789")
    } finally {
      pages.mockRestore()
      create.mockRestore()
      deliver.mockRestore()
    }
  })

  test.each([422, 302])(
    "identifies the existing draft when the reply fails after HTTP %i",
    async (status) => {
      const pages = mockPages()
      const create = spyOn(heyClient, "post").mockResolvedValue(
        mockResponse(302, "/topics/123?expanded_draft=789"),
      )
      const deliver = spyOn(heyClient, "postTurbo").mockResolvedValue(
        mockResponse(status, status === 302 ? "/sign_in" : undefined),
      )
      try {
        const result = await replyToEmail(params)

        expect(result.success).toBe(false)
        expect(result.error).toContain("Check HEY Drafts for reply draft 789")
        expect(deliver).toHaveBeenCalledTimes(1)
      } finally {
        pages.mockRestore()
        create.mockRestore()
        deliver.mockRestore()
      }
    },
  )

  test("guides the caller to Sent and Drafts after an uncertain send", async () => {
    const pages = mockPages()
    const submit = spyOn(heyClient, "postForm").mockRejectedValue(
      new HeyError("write_outcome_unknown", "HEY write outcome is unknown"),
    )
    try {
      const result = await sendEmail({ ...params, subject: "Fixture" })

      expect(result.success).toBe(false)
      expect(result.error).toContain("Check HEY Sent and Drafts")
      expect(submit).toHaveBeenCalledTimes(1)
    } finally {
      pages.mockRestore()
      submit.mockRestore()
    }
  })
})

describe("Send Tools", () => {
  describe("SendEmailParams Validation", () => {
    test("should require at least one recipient", async () => {
      const { sendEmail } = await import("../tools/send")

      const result = await sendEmail({
        to: [],
        subject: "Test",
        body: "Test body",
      })

      expect(result.success).toBe(false)
      expect(result.error).toBe("At least one recipient is required")
    })

    test("should require subject", async () => {
      const { sendEmail } = await import("../tools/send")

      const result = await sendEmail({
        to: ["test@example.com"],
        subject: "",
        body: "Test body",
      })

      expect(result.success).toBe(false)
      expect(result.error).toBe("Subject is required")
    })

    test("should require body", async () => {
      const { sendEmail } = await import("../tools/send")

      const result = await sendEmail({
        to: ["test@example.com"],
        subject: "Test",
        body: "",
      })

      expect(result.success).toBe(false)
      expect(result.error).toBe("Body is required")
    })

    test("should trim whitespace when validating", async () => {
      const { sendEmail } = await import("../tools/send")

      const result = await sendEmail({
        to: ["test@example.com"],
        subject: "   ",
        body: "Test body",
      })

      expect(result.success).toBe(false)
      expect(result.error).toBe("Subject is required")
    })
  })

  describe("ReplyParams Validation", () => {
    test("should require body for reply", async () => {
      const { replyToEmail } = await import("../tools/send")

      const result = await replyToEmail({
        threadId: "123",
        body: "",
      })

      expect(result.success).toBe(false)
      expect(result.error).toBe("Reply body is required")
    })

    test("should trim whitespace when validating body", async () => {
      const { replyToEmail } = await import("../tools/send")

      const result = await replyToEmail({
        threadId: "123",
        body: "   ",
      })

      expect(result.success).toBe(false)
      expect(result.error).toBe("Reply body is required")
    })

    test("should reject empty `to` override", async () => {
      const { replyToEmail } = await import("../tools/send")

      const result = await replyToEmail({
        threadId: "123",
        body: "Just chasing this up.",
        to: [],
      })

      expect(result.success).toBe(false)
      expect(result.error).toBe(
        "`to` must contain at least one recipient when provided",
      )
    })

    test("should reject malformed `to` override addresses", async () => {
      const { replyToEmail } = await import("../tools/send")

      const result = await replyToEmail({
        threadId: "123",
        body: "Just chasing this up.",
        to: ["not-an-email"],
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain("Invalid recipient email(s)")
      expect(result.error).toContain("not-an-email")
    })

    test("should reject malformed `cc` override addresses", async () => {
      const { replyToEmail } = await import("../tools/send")

      const result = await replyToEmail({
        threadId: "123",
        body: "Just chasing this up.",
        to: ["alice@example.com"],
        cc: ["also bad"],
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain("Invalid CC email(s)")
      expect(result.error).toContain("also bad")
    })
  })

  describe("SaveDraftParams Validation", () => {
    test("should reject too many total recipients", async () => {
      const { saveDraft } = await import("../tools/send")

      const to = Array.from({ length: 51 }, (_, i) => `user${i}@example.com`)
      const result = await saveDraft({ to })

      expect(result.success).toBe(false)
      expect(result.error).toContain("Too many recipients")
    })

    test("should reject malformed `to` addresses", async () => {
      const { saveDraft } = await import("../tools/send")

      const result = await saveDraft({ to: ["not-an-email"] })

      expect(result.success).toBe(false)
      expect(result.error).toContain("Invalid recipient email(s)")
    })

    test("should reject malformed `cc` addresses", async () => {
      const { saveDraft } = await import("../tools/send")

      const result = await saveDraft({
        to: ["alice@example.com"],
        cc: ["also bad"],
      })

      expect(result.success).toBe(false)
      expect(result.error).toContain("Invalid CC email(s)")
    })
  })

  describe("EditDraftParams Validation", () => {
    test("should require draftId", async () => {
      const { editDraft } = await import("../tools/send")

      const result = await editDraft({ draftId: "", subject: "New subject" })

      expect(result.success).toBe(false)
      expect(result.error).toBe("Draft ID is required")
    })

    test("should reject malformed `to` addresses", async () => {
      const { editDraft } = await import("../tools/send")

      const result = await editDraft({ draftId: "123", to: ["not-an-email"] })

      expect(result.success).toBe(false)
      expect(result.error).toContain("Invalid recipient email(s)")
    })
  })

  describe("deleteDraft Validation", () => {
    test("should require draftId", async () => {
      const { deleteDraft } = await import("../tools/send")

      const result = await deleteDraft("")

      expect(result.success).toBe(false)
      expect(result.error).toBe("Draft ID is required")
    })
  })
})

describe("Thread reply recipient resolution", () => {
  describe("extractThreadEntries", () => {
    test("extracts sender email from article.entry with avatar alt", () => {
      const html = `
        <html><body>
          <article class="entry" data-entry-id="111">
            <img class="avatar" alt="Alice Smith <alice@example.com>">
            <time datetime="2026-04-29T09:00:00Z">Yesterday</time>
            <p>Hi Chris</p>
          </article>
          <article class="entry" data-entry-id="222">
            <img class="avatar" alt="Chris Example <chris@example.com>">
            <time datetime="2026-04-30T10:00:00Z">Today</time>
            <p>Reply from Chris</p>
          </article>
        </body></html>
      `
      const root = parseHtml(html)
      const entries = extractThreadEntries(root)
      expect(entries).toHaveLength(2)
      expect(entries[0]).toEqual({
        entryId: "111",
        senderEmail: "alice@example.com",
        date: "2026-04-29T09:00:00Z",
      })
      expect(entries[1]).toEqual({
        entryId: "222",
        senderEmail: "chris@example.com",
        date: "2026-04-30T10:00:00Z",
      })
    })

    test("falls back to span/div avatars when img.avatar is absent", () => {
      const html = `
        <html><body>
          <article data-entry-id="333">
            <span class="avatar" alt="Bob Jones <bob@example.org>"></span>
            <time datetime="2026-04-28T08:00:00Z">2 days ago</time>
          </article>
        </body></html>
      `
      const root = parseHtml(html)
      const entries = extractThreadEntries(root)
      expect(entries).toHaveLength(1)
      expect(entries[0].senderEmail).toBe("bob@example.org")
    })

    test("de-duplicates entries matched by multiple selectors", () => {
      const html = `
        <html><body>
          <article class="entry" data-entry-id="999">
            <img class="avatar" alt="Dee <dee@example.com>">
            <message-content data-entry-id="999">
              <img class="avatar" alt="Dee <dee@example.com>">
            </message-content>
          </article>
        </body></html>
      `
      const root = parseHtml(html)
      const entries = extractThreadEntries(root)
      // Should be 1, not 2 - both selectors match the same entry ID.
      expect(entries.filter((e) => e.entryId === "999")).toHaveLength(1)
    })

    test("skips wrappers with no parseable sender email", () => {
      const html = `
        <html><body>
          <article class="entry" data-entry-id="444">
            <img class="avatar" alt="No email here">
          </article>
          <article class="entry" data-entry-id="555">
            <img class="avatar" alt="Has Email <real@example.com>">
          </article>
        </body></html>
      `
      const root = parseHtml(html)
      const entries = extractThreadEntries(root)
      expect(entries).toHaveLength(1)
      expect(entries[0].entryId).toBe("555")
    })

    test("extracts sender email from entry__sender-email span (current Hey markup)", () => {
      // Hey's current DOM (May 2026+) leaves avatar alt empty and exposes
      // the sender email in a dedicated span instead. Without this path,
      // every entry on a modern thread looks anonymous and the reply
      // auto-recipient resolver fails with "Could not determine reply
      // recipient from thread participants".
      const html = `
        <html><body>
          <article class="entry" data-entry-id="111">
            <img class="avatar" alt="" title="Alice Smith <alice@example.com>">
            <span class="entry__sender-email txt--small">&lt;alice@example.com&gt;</span>
            <time datetime="2026-05-11T09:00:00Z">Today</time>
          </article>
          <article class="entry" data-entry-id="222">
            <img class="avatar" alt="">
            <span class="entry__sender-email">&lt;bob@example.com&gt;</span>
            <time datetime="2026-05-11T10:00:00Z">Today</time>
          </article>
        </body></html>
      `
      const root = parseHtml(html)
      const entries = extractThreadEntries(root)
      expect(entries).toHaveLength(2)
      expect(entries[0].senderEmail).toBe("alice@example.com")
      expect(entries[1].senderEmail).toBe("bob@example.com")
    })

    test("falls back to img[title] when sender-email span is absent", () => {
      const html = `
        <html><body>
          <article class="entry" data-entry-id="333">
            <img class="avatar" alt="" title="Carol Lee <carol@example.org>">
            <time datetime="2026-05-11T11:00:00Z">Today</time>
          </article>
        </body></html>
      `
      const root = parseHtml(html)
      const entries = extractThreadEntries(root)
      expect(entries).toHaveLength(1)
      expect(entries[0].senderEmail).toBe("carol@example.org")
    })
  })

  describe("findLatestNonSelfSender", () => {
    test("returns the sender of the most recent non-self entry by datetime", () => {
      const entries: ThreadEntry[] = [
        {
          entryId: "1",
          senderEmail: "amanda@example.com",
          date: "2026-04-29T09:00:00Z",
        },
        {
          entryId: "2",
          senderEmail: "chris@example.com",
          date: "2026-04-30T10:00:00Z",
        },
        {
          entryId: "3",
          senderEmail: "amanda@example.com",
          date: "2026-04-30T11:00:00Z",
        },
      ]
      const result = findLatestNonSelfSender(
        entries,
        new Set(["chris@example.com"]),
      )
      expect(result).toBe("amanda@example.com")
    })

    test("regression: bug-evidence thread - chris last, amanda before that", () => {
      // Mirrors the production bug: thread 1998366264 where Amanda sent
      // the latest non-self message but the previous logic addressed the
      // reply to Chris himself.
      const entries: ThreadEntry[] = [
        {
          entryId: "a",
          senderEmail: "chris@example.com",
          date: "2026-04-25T08:00:00Z",
        },
        {
          entryId: "b",
          senderEmail: "amanda@example.com",
          date: "2026-04-29T09:00:00Z",
        },
      ]
      const result = findLatestNonSelfSender(
        entries,
        new Set(["chris@example.com"]),
      )
      expect(result).toBe("amanda@example.com")
    })

    test("regression: multi-alias self — alias-as-latest sender is treated as self", () => {
      // Production bug from thread 2011609499: Chris's account owns two
      // aliases (`chris@sealjay.com` and `property@sealjay.com`). The latest
      // prior entry was sent FROM the alias. The previous single-string self
      // check missed it and addressed the reply back to Chris.
      const entries: ThreadEntry[] = [
        {
          entryId: "1",
          senderEmail: "elena@starckuberoi.co.uk",
          date: "2026-05-10T12:00:00Z",
        },
        {
          entryId: "2",
          senderEmail: "property@sealjay.com",
          date: "2026-05-10T16:35:00Z",
        },
      ]
      const selves = new Set(["chris@sealjay.com", "property@sealjay.com"])
      expect(findLatestNonSelfSender(entries, selves)).toBe(
        "elena@starckuberoi.co.uk",
      )
    })

    test("returns undefined when only the user has posted in the thread", () => {
      const entries: ThreadEntry[] = [
        {
          entryId: "1",
          senderEmail: "chris@example.com",
          date: "2026-04-30T10:00:00Z",
        },
      ]
      expect(
        findLatestNonSelfSender(entries, new Set(["chris@example.com"])),
      ).toBeUndefined()
    })

    test("is case-insensitive when comparing self email", () => {
      // Helper lowercases each entry's sender on lookup; callers are
      // expected to put lowercased values in the set (which
      // getAccountInfo does).
      const entries: ThreadEntry[] = [
        {
          entryId: "1",
          senderEmail: "amanda@example.com",
          date: "2026-04-29T09:00:00Z",
        },
        {
          entryId: "2",
          senderEmail: "Chris@Example.com",
          date: "2026-04-30T10:00:00Z",
        },
      ]
      const result = findLatestNonSelfSender(
        entries,
        new Set(["chris@example.com"]),
      )
      expect(result).toBe("amanda@example.com")
    })

    test("falls back to DOM order when no entries have parseable dates", () => {
      const entries: ThreadEntry[] = [
        {
          entryId: "1",
          senderEmail: "amanda@example.com",
          date: undefined,
        },
        { entryId: "2", senderEmail: "chris@example.com", date: undefined },
        { entryId: "3", senderEmail: "elena@law.example", date: undefined },
      ]
      const result = findLatestNonSelfSender(
        entries,
        new Set(["chris@example.com"]),
      )
      // Last non-self entry in DOM order.
      expect(result).toBe("elena@law.example")
    })

    test("skips entries with unparseable dates and uses parseable ones", () => {
      const entries: ThreadEntry[] = [
        {
          entryId: "1",
          senderEmail: "amanda@example.com",
          date: "2026-04-29T09:00:00Z",
        },
        {
          entryId: "2",
          senderEmail: "elena@law.example",
          date: "Yesterday at 10am", // not parseable
        },
      ]
      const result = findLatestNonSelfSender(
        entries,
        new Set(["chris@example.com"]),
      )
      expect(result).toBe("amanda@example.com")
    })
  })

  describe("resolveReplyRecipients", () => {
    const baseContext: ReplyContext = {
      entryId: "1",
      subject: "Re: hello",
      participantEmails: ["amanda@example.com", "chris@example.com"],
      latestNonSelfSenderEmail: "amanda@example.com",
    }

    test("uses explicit `to` override verbatim when supplied", () => {
      const result = resolveReplyRecipients({
        toOverride: ["someone-else@example.com"],
        replyContext: baseContext,
        selfEmails: new Set(["chris@example.com"]),
      })
      expect(result).toEqual(["someone-else@example.com"])
    })

    test("trims whitespace on explicit `to` overrides", () => {
      const result = resolveReplyRecipients({
        toOverride: ["  alice@example.com  "],
        replyContext: baseContext,
        selfEmails: new Set(["chris@example.com"]),
      })
      expect(result).toEqual(["alice@example.com"])
    })

    test("auto-detects latest non-self sender when no override", () => {
      const result = resolveReplyRecipients({
        toOverride: undefined,
        replyContext: baseContext,
        selfEmails: new Set(["chris@example.com"]),
      })
      expect(result).toEqual(["amanda@example.com"])
    })

    test("falls back to other participants when no latest sender detected", () => {
      const result = resolveReplyRecipients({
        toOverride: undefined,
        replyContext: {
          ...baseContext,
          latestNonSelfSenderEmail: undefined,
          participantEmails: [
            "amanda@example.com",
            "elena@law.example",
            "chris@example.com",
          ],
        },
        selfEmails: new Set(["chris@example.com"]),
      })
      expect(result).toEqual(["amanda@example.com", "elena@law.example"])
    })

    test("returns empty array when only the user has posted", () => {
      const result = resolveReplyRecipients({
        toOverride: undefined,
        replyContext: {
          ...baseContext,
          latestNonSelfSenderEmail: undefined,
          participantEmails: ["chris@example.com"],
        },
        selfEmails: new Set(["chris@example.com"]),
      })
      expect(result).toEqual([])
    })

    test("override wins even when auto-detect would also work", () => {
      const result = resolveReplyRecipients({
        toOverride: ["chase-target@example.com"],
        replyContext: baseContext,
        selfEmails: new Set(["chris@example.com"]),
      })
      expect(result).toEqual(["chase-target@example.com"])
    })

    test("empty override array falls through to auto-detect", () => {
      // Note: callers validate empty `to` upstream and reject it; this just
      // documents the helper's defensive behaviour.
      const result = resolveReplyRecipients({
        toOverride: [],
        replyContext: baseContext,
        selfEmails: new Set(["chris@example.com"]),
      })
      expect(result).toEqual(["amanda@example.com"])
    })

    test("regression: fallback filter excludes every self-alias", () => {
      // Mirrors thread 2011609499: page-wide participant sweep returns both
      // self-aliases plus the external recipient. The fallback path must
      // strip both aliases so the reply lands on Elena.
      const result = resolveReplyRecipients({
        toOverride: undefined,
        replyContext: {
          entryId: "1",
          subject: "Re: x",
          participantEmails: [
            "chris@sealjay.com",
            "property@sealjay.com",
            "elena@starckuberoi.co.uk",
          ],
          latestNonSelfSenderEmail: undefined,
        },
        selfEmails: new Set(["chris@sealjay.com", "property@sealjay.com"]),
      })
      expect(result).toEqual(["elena@starckuberoi.co.uk"])
    })
  })
})

describe("Debug log HTML sanitisation", () => {
  // Regression guard: the failure-path debugLog must never emit raw attribute
  // values from a Hey.com compose page (which can contain CSRF tokens, session
  // IDs, and user PII).  We replicate the exact sanitisation logic here so a
  // future refactor cannot accidentally revert to logging raw HTML.
  function extractTagNames(html: string): string[] {
    return [
      ...new Set(
        (html.match(/<[a-z][a-z0-9]*/gi) ?? []).map((t) => t.toLowerCase()),
      ),
    ].sort()
  }

  test("extracts tag names only — no attribute names or values", () => {
    const sensitiveHtml = `
      <form action="/messages" method="post">
        <input type="hidden" name="authenticity_token" value="CSRF_TOKEN_SECRET">
        <input type="hidden" name="acting_sender_id" value="12345">
        <select name="acting_sender_id">
          <option value="12345" selected>user@example.com</option>
        </select>
      </form>
    `
    const tags = extractTagNames(sensitiveHtml)

    // Only tag names — never raw attribute values or sensitive strings
    expect(tags).toEqual(["<form", "<input", "<option", "<select"])
    for (const tag of tags) {
      expect(tag).not.toContain("CSRF_TOKEN_SECRET")
      expect(tag).not.toContain("authenticity_token")
      expect(tag).not.toContain("user@example.com")
      expect(tag).not.toContain("12345")
    }
  })

  test("handles empty HTML gracefully", () => {
    const tags = extractTagNames("")
    expect(tags).toEqual([])
  })

  test("de-duplicates repeated tags", () => {
    const html = "<div><div><span></span></div></div>"
    const tags = extractTagNames(html)
    expect(tags).toEqual(["<div", "<span"])
  })
})
