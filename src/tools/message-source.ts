import { type HTMLElement, parse } from "node-html-parser"
import { HeyError } from "../errors"
import { type HeyPage, heyClient } from "../hey-client"

const MAX_RAW_MESSAGE_BYTES = 40 * 1024 * 1024
const ID = /^[A-Za-z0-9_-]{1,100}$/
const BODY = "message-content, template, iframe, .entry__content, .trix-content"
const ENTRY = ".entry.entry--sheet"
const POSTING =
  "article.posting, turbo-frame[id^=posting_], article[data-identifier^=posting_]"

function checkId(id: string): void {
  if (!ID.test(id)) throw new Error("Invalid HEY message ID")
}

export async function findMessagePage(
  id: string,
  includeBundles = false,
): Promise<HeyPage | undefined> {
  checkId(id)
  const paths = [`/topics/${id}`, `/topics/${id}/entries`, `/postings/${id}`]
  if (includeBundles) paths.push(`/postings/${id}/bundles/unseen`)
  paths.push(`/entries/${id}`, `/messages/${id}`)

  for (const path of paths) {
    try {
      return await heyClient.fetchPage(path)
    } catch (error) {
      if (!(error instanceof HeyError && error.status === 404)) throw error
    }
  }
  return undefined
}

function entryId(entry: HTMLElement): string | undefined {
  return (
    entry.getAttribute("id")?.match(/^entry_([A-Za-z0-9_-]+)$/)?.[1] ??
    entry.getAttribute("data-entry-id")?.replace(/^entry_/, "")
  )
}

function postingId(entry: HTMLElement): string | undefined {
  return (
    entry.getAttribute("id")?.match(/^posting_([A-Za-z0-9_-]+)$/)?.[1] ??
    entry
      .getAttribute("data-identifier")
      ?.match(/^posting_([A-Za-z0-9_-]+)$/)?.[1] ??
    entry.getAttribute("data-posting-id")?.replace(/^posting_/, "")
  )
}

function entryMessageId(
  entry: HTMLElement,
  pageUrl: URL,
  scope = ENTRY,
): string | undefined {
  const ids = new Set<string>()
  const metadataId = entry.getAttribute("data-message-id")
  if (metadataId && ID.test(metadataId)) ids.add(metadataId)

  for (const control of entry.querySelectorAll("a[href$='.text']")) {
    if (
      control.closest(BODY) ||
      control.closest(scope) !== entry ||
      (scope === POSTING && control.closest(ENTRY)) ||
      control.text.trim().toLowerCase() !== "view original"
    ) {
      continue
    }

    const href = control.getAttribute("href")
    if (!href) continue
    try {
      const link = new URL(href, pageUrl)
      const match = link.pathname.match(
        /^\/messages\/([A-Za-z0-9_-]{1,100})\.text$/,
      )
      if (
        match &&
        link.origin === pageUrl.origin &&
        !link.username &&
        !link.password
      ) {
        ids.add(match[1])
      }
    } catch {
      // Ignore controls without a valid URL.
    }
  }

  return ids.size === 1 ? ids.values().next().value : undefined
}

function standaloneMessageId(
  root: HTMLElement,
  url: URL,
  id: string,
): string | undefined {
  const standalone = url.pathname.match(
    /^\/(entries|postings)\/([A-Za-z0-9_-]+)\/?$/,
  )
  if (!standalone || standalone[2] !== id) return undefined

  if (standalone[1] === "entries") {
    const exact = root
      .querySelectorAll(ENTRY)
      .filter(
        (entry) =>
          entryId(entry) === id &&
          !entry.closest(BODY) &&
          !entry.parentNode?.closest(ENTRY),
      )
    return exact.length === 1 ? entryMessageId(exact[0], url) : undefined
  }

  const owners = root
    .querySelectorAll(POSTING)
    .filter(
      (posting) =>
        postingId(posting) === id &&
        !posting.closest(BODY) &&
        !posting.closest(ENTRY) &&
        !posting.parentNode?.closest(POSTING),
    )
  if (owners.length !== 1) return undefined
  const [owner] = owners
  const entries = owner
    .querySelectorAll(ENTRY)
    .filter(
      (entry) =>
        entry.parentNode?.closest(POSTING) === owner &&
        !entry.closest(BODY) &&
        !entry.parentNode?.closest(ENTRY) &&
        entryId(entry),
    )
  if (entries.length > 1) return undefined
  return entries.length === 1
    ? entryMessageId(entries[0], url)
    : entryMessageId(owner, url, POSTING)
}

/**
 * Use the final same-origin route and its own entry controls. A posting or
 * entry redirected to a topic must identify exactly one member of the topic.
 */
export function messageIdsForPage(
  page: HeyPage,
  requestedId: string,
  selection: "first" | "thread",
): string[] {
  const { url, text } = page
  const directMessageId = url.pathname.match(
    /^\/messages\/([A-Za-z0-9_-]+)(?:\/edit)?\/?$/,
  )?.[1]
  if (directMessageId === requestedId) return [requestedId]

  const topicId = url.pathname.match(
    /^\/topics\/([A-Za-z0-9_-]+)(?:\/entries)?\/?$/,
  )?.[1]
  const root = parse(text)
  if (!topicId) {
    const id = standaloneMessageId(root, url, requestedId)
    return id ? [id] : []
  }

  const ownedEntries = root
    .querySelectorAll("[data-topic-id]")
    .flatMap((owner) => {
      if (
        owner.getAttribute("data-topic-id") !== topicId ||
        owner.closest(BODY) ||
        owner.closest(ENTRY)
      ) {
        return []
      }

      const entries = owner
        .querySelectorAll(ENTRY)
        .filter(
          (entry) =>
            entry.parentNode?.closest("[data-topic-id]") === owner &&
            !entry.closest(BODY) &&
            !entry.parentNode?.closest(ENTRY) &&
            entryId(entry),
        )
      return entries.length > 0 ? [entries] : []
    })
  if (ownedEntries.length !== 1) return []
  const [entries] = ownedEntries

  const anchor = url.hash.match(/^#__entry_([A-Za-z0-9_-]+)$/)?.[1]
  if (anchor || requestedId !== topicId) {
    const matches = entries.filter((entry) =>
      anchor
        ? entryId(entry) === anchor
        : entryId(entry) === requestedId || postingId(entry) === requestedId,
    )
    if (matches.length !== 1) return []
    const id = entryMessageId(matches[0], url)
    return id ? [id] : []
  }

  const selected = selection === "first" ? entries.slice(0, 1) : entries
  return [
    ...new Set(selected.flatMap((entry) => entryMessageId(entry, url) ?? [])),
  ]
}

export async function resolveMessageId(id: string): Promise<string> {
  const page = await findMessagePage(id)
  if (!page) return id
  const [messageId] = messageIdsForPage(page, id, "first")
  if (!messageId)
    throw new Error(
      "Could not verify which HEY message contains the attachment",
    )
  return messageId
}

export async function fetchMessageSource(id: string): Promise<string> {
  checkId(id)
  const path = `/messages/${id}.text`
  const page = await heyClient.fetchPage(path, {
    maxBytes: MAX_RAW_MESSAGE_BYTES,
  })
  if (page.url.pathname !== path)
    throw new Error("HEY source did not match the requested message")
  return page.text
}
