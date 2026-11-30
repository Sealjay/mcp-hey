import { describe, expect, spyOn, test } from "bun:test"
import { HeyError } from "../errors"
import { HeyClient, heyClient } from "../hey-client"
import { getCalendarInvite } from "../tools/attachments"
import { readEmail } from "../tools/read"

const ORIGIN = "https://app.hey.com"
const TOPIC = [
  '<button data-topic-id="read-fixture-topic">Read options</button>',
  '<main data-topic-id="read-fixture-topic">',
  '<article class="entry entry--sheet" id="entry_fixture-first" data-message-id="fixture-message-1">',
  "<message-content><template><p>First email body</p></template></message-content>",
  "</article>",
  '<article class="entry entry--sheet" id="entry_fixture-second">',
  '<a href="/messages/fixture-message-2.text">View original</a>',
  "</article>",
  "</main>",
].join("\n")
const CALENDAR = [
  "From: Organiser <organiser@example.com>",
  "Subject: Schedule",
  "Content-Type: text/calendar",
  "",
  "BEGIN:VCALENDAR",
  "BEGIN:VEVENT",
  "SUMMARY:Team lunch",
  "DTSTART:20260513T120000Z",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n")

function mockPage(routes: Record<string, { path: string; text: string }>) {
  return spyOn(heyClient, "fetchPage").mockImplementation(async (path) => {
    const page = routes[path]
    if (!page) throw new HeyError("request_failed", "HTTP 404", 404)
    return { text: page.text, url: new URL(page.path, ORIGIN) }
  })
}

describe("HEY message identity", () => {
  test("resolves a posting redirect to the attachment belonging to its own entry", async () => {
    const fetchPage = mockPage({
      "/postings/fixture-posting": {
        path: "/topics/read-fixture-topic#__entry_fixture-second",
        text: TOPIC,
      },
      "/messages/fixture-message-2.text": {
        path: "/messages/fixture-message-2.text",
        text: CALENDAR,
      },
    })
    try {
      const invite = await getCalendarInvite({ emailId: "fixture-posting" })
      expect(invite.title).toBe("Team lunch")
      expect(fetchPage.mock.calls.map(([path]) => path)).toEqual([
        "/topics/fixture-posting",
        "/topics/fixture-posting/entries",
        "/postings/fixture-posting",
        "/messages/fixture-message-2.text",
      ])
    } finally {
      fetchPage.mockRestore()
    }
  })

  test("uses an exact owner on a standalone posting page", async () => {
    const fetchPage = mockPage({
      "/postings/fixture-standalone": {
        path: "/postings/fixture-standalone",
        text: '<turbo-frame id="posting_fixture-standalone"><article class="entry entry--sheet" id="entry_fixture-second" data-message-id="fixture-message-2"></article></turbo-frame>',
      },
      "/messages/fixture-message-2.text": {
        path: "/messages/fixture-message-2.text",
        text: CALENDAR,
      },
    })
    try {
      const invite = await getCalendarInvite({ emailId: "fixture-standalone" })
      expect(invite.title).toBe("Team lunch")
    } finally {
      fetchPage.mockRestore()
    }
  })

  test("validates text entry limits before making requests", async () => {
    const fetchPage = mockPage({})
    try {
      await expect(
        readEmail("fixture-topic", { format: "text", maxEntries: 101 }),
      ).rejects.toThrow("must be an integer")
      expect(fetchPage).not.toHaveBeenCalled()
    } finally {
      fetchPage.mockRestore()
    }
  })

  test("asks for the containing message when a posting has no entry mapping", async () => {
    const fetchPage = mockPage({
      "/postings/fixture-ambiguous": {
        path: "/topics/read-fixture-topic",
        text: TOPIC,
      },
    })
    try {
      await expect(
        getCalendarInvite({ emailId: "fixture-ambiguous" }),
      ).rejects.toThrow("Could not verify which HEY message")
      expect(fetchPage.mock.calls.map(([path]) => path)).toEqual([
        "/topics/fixture-ambiguous",
        "/topics/fixture-ambiguous/entries",
        "/postings/fixture-ambiguous",
      ])
    } finally {
      fetchPage.mockRestore()
    }
  })

  test("keeps an attachment-only entry in text reads and preserves the HTML cache", async () => {
    const fetchPage = mockPage({
      "/topics/read-fixture-topic": {
        path: "/topics/read-fixture-topic",
        text: TOPIC,
      },
      "/messages/fixture-message-1.text": {
        path: "/messages/fixture-message-1.text",
        text: "Subject: First email\r\n\r\nPlain first email",
      },
      "/messages/fixture-message-2.text": {
        path: "/messages/fixture-message-2.text",
        text: CALENDAR,
      },
    })
    try {
      await readEmail("read-fixture-topic", { forceRefresh: true })
      fetchPage.mockClear()
      const { data } = await readEmail("read-fixture-topic", {
        format: "text",
        maxEntries: 2,
      })
      expect(data.entries?.map((entry) => entry.entryId)).toEqual([
        "fixture-message-1",
        "fixture-message-2",
      ])
      expect(data.entries?.[0]?.body).toBe("Plain first email")
      expect(data.entries?.[1]?.body).toBe("")
      expect(data.entries?.[1]?.calendar_invites?.[0]?.summary).toBe(
        "Team lunch",
      )
      expect(fetchPage.mock.calls.map(([path]) => path)).toEqual([
        "/topics/read-fixture-topic",
        "/messages/fixture-message-1.text",
        "/messages/fixture-message-2.text",
      ])
      const html = await readEmail("read-fixture-topic")
      expect(html.data.body).toContain("<p>First email body</p>")
      expect(html._cache.source).toBe("cache")
    } finally {
      fetchPage.mockRestore()
    }
  })

  test("keeps a Paper Trail bundle readable in HTML without guessing a message", async () => {
    const fetchPage = mockPage({
      "/postings/fixture-bundle/bundles/unseen": {
        path: "/postings/fixture-bundle/bundles/unseen",
        text: "<main><h1>New From Receipts</h1><message-content>Weekly receipt</message-content></main>",
      },
    })
    try {
      const { data } = await readEmail("fixture-bundle", { forceRefresh: true })
      expect(data.body).toContain("Weekly receipt")
      expect(data.attachments).toBeUndefined()
      expect(fetchPage.mock.calls).toHaveLength(4)
    } finally {
      fetchPage.mockRestore()
    }
  })
})

describe("response byte limits", () => {
  function streamedResponse(chunks: Uint8Array[]) {
    let cancelled = false
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = chunks.shift()
          if (chunk) controller.enqueue(chunk)
          else controller.close()
        },
        cancel() {
          cancelled = true
        },
      }),
    )
    return { response, wasCancelled: () => cancelled }
  }

  test("counts bytes and decodes a UTF-8 character split across chunks", async () => {
    const encoded = new TextEncoder().encode("Zoë")
    const { response } = streamedResponse([
      encoded.subarray(0, 3),
      encoded.subarray(3),
    ])
    const client = new HeyClient()
    const fetch = spyOn(client, "fetch").mockResolvedValue(response)
    try {
      expect((await client.fetchPage("/topics/1", { maxBytes: 4 })).text).toBe(
        "Zoë",
      )
    } finally {
      fetch.mockRestore()
    }
  })

  test("cancels an over-budget stream before consuming the remainder", async () => {
    const encoder = new TextEncoder()
    const { response, wasCancelled } = streamedResponse([
      encoder.encode("hello"),
      encoder.encode(" world"),
      encoder.encode(" this remains unread"),
    ])
    const client = new HeyClient()
    const fetch = spyOn(client, "fetch").mockResolvedValue(response)
    try {
      await expect(
        client.fetchPage("/topics/1", { maxBytes: 6 }),
      ).rejects.toThrow("limit")
      expect(wasCancelled()).toBe(true)
    } finally {
      fetch.mockRestore()
    }
  })
})
