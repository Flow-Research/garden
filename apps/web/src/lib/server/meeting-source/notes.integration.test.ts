import { randomUUID } from 'node:crypto'
import { Kind, WorkspaceId } from '@garden/brain/domain'
import { membersScope, orgScope } from '@garden/brain/domain/scope'
import { HelixError, MeetingNotesTooLarge } from '@garden/brain/errors'
import { Brain, type BrainShape } from '@garden/brain/services/brain'
import {
  calendarMeeting,
  calendarSyncState,
  meetingApproval,
  meetingNotes,
  member,
  user,
  workspaceEvent,
} from '@garden/db/schema'
import { startTestDb, type TestDb } from '@garden/db/testing'
import { and, eq, sql } from 'drizzle-orm'
import { DateTime, Effect } from 'effect'
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest'
import {
  documentCount,
  editedModifiedTime,
  firstModifiedTime,
  forgetAttendees,
  setup,
} from '@/test/meeting-notes'
import { expireMeetingAccess } from './expire-access'
import { meetingExtractionSchema } from './extraction'
import { meetingExamples } from './extraction.fixtures'
import { readNotesDocument, saveMeetingNotes } from './notes'
import * as changes from './notes-change'
import { resolveMeetingExtraction } from './resolution'

describe.skipIf(process.env.GARDEN_ITEST_HELIX !== '1')(
  'Meeting notes persistence',
  () => {
    let testDb: TestDb
    beforeAll(async () => {
      testDb = await startTestDb()
    })
    afterAll(async () => {
      await testDb?.cleanup()
    })

    const eventsFor = (workspaceId: string) =>
      testDb.db
        .select()
        .from(workspaceEvent)
        .where(eq(workspaceEvent.workspaceId, workspaceId))
        .orderBy(workspaceEvent.seq)
    const readyEventsFor = async (workspaceId: string) =>
      (await eventsFor(workspaceId)).filter(
        (event) => event.type === 'meeting.notes.ready.v1',
      )

    it('tracks a Calendar attachment and saves the matching Drive notes', async () => {
      const { ada, event, write, save, row, document, fileId } = await setup(
        testDb.db,
      )
      const driveName = 'Planning - 2026-12-01 14:00 UTC - Notes by Gemini'

      await write(
        ada.id,
        event(ada.id, {
          attachments: [
            {
              fileId,
              title: 'Notes by Gemini',
              mimeType: 'application/vnd.google-apps.document',
            },
          ],
        }),
      )

      await expect(row()).resolves.toMatchObject({
        leadUserId: ada.id,
        fileId,
      })
      await save({ name: driveName, text: 'Imported note text' })
      await expect(document()).resolves.toMatchObject({
        label: driveName,
        body: 'Imported note text',
      })
    })

    it('saves the canonical Document, exact audience and HAS_NOTES link; reruns and edits reuse it', async () => {
      const context = await setup(testDb.db)
      const {
        ada,
        tunde,
        third,
        workspaceId,
        fileId,
        write,
        save,
        document,
        noteLinks,
        read,
        row,
      } = context
      await write(ada.id)
      await expect(row()).resolves.toMatchObject({
        leadUserId: ada.id,
        calendarKey: ada.id,
        googleEventId: context.event(ada.id).id,
        modifiedTime: null,
      })
      await save({
        name: 'Planning contact@example.test - Notes by Gemini',
        text: 'Ask ada@example.test\n\nNext: tunde@example.test\nDone\n',
      })
      const saved = await document()
      expect(saved).toMatchObject({
        type: 'document',
        kind: 'note',
        canonical: { type: 'gdrive', value: `gdrive:${fileId}` },
        label: 'Planning  - Notes by Gemini',
        body: 'Ask \n\nNext: \nDone\n',
        scope: membersScope([ada.id, tunde.id]),
        origin: { actor: { _tag: 'Human', userId: ada.id } },
      })
      if (saved === null) throw new Error('Missing document')
      await expect(read(saved.id, ada.id)).resolves.not.toBeNull()
      await expect(read(saved.id, tunde.id)).resolves.not.toBeNull()
      await expect(read(saved.id, third.id)).resolves.toBeNull()
      await expect(noteLinks()).resolves.toEqual([saved.id])
      await expect(row()).resolves.toMatchObject({
        modifiedTime: firstModifiedTime,
      })
      await save()
      await save({ text: 'Edited\nnotes', modifiedTime: editedModifiedTime })
      await expect(document()).resolves.toMatchObject({
        id: saved.id,
        body: 'Edited\nnotes',
      })
      await expect(noteLinks()).resolves.toEqual([saved.id])
      await expect(row()).resolves.toMatchObject({
        modifiedTime: editedModifiedTime,
      })
      await expect(documentCount(workspaceId, fileId)).resolves.toBe(1)
    })

    it('does not import a non-lead guest’s private attachment', async () => {
      const { ada, tunde, fileId, event, write, rows } = await setup(testDb.db)
      await write(ada.id)
      await write(
        tunde.id,
        event(tunde.id, {
          attachments: [
            {
              fileId: 'private-guest-file',
              title: 'Private - Notes by Gemini',
              mimeType: 'application/vnd.google-apps.document',
            },
          ],
        }),
      )
      expect((await rows()).map((value) => value.fileId)).toEqual([fileId])
    })

    it('updates the saved lead copy when the organizer takes over', async () => {
      const { ada, tunde, event, write, row } = await setup(testDb.db)
      await write(tunde.id)
      await expect(row()).resolves.toMatchObject({
        leadUserId: tunde.id,
        calendarKey: tunde.id,
        googleEventId: event(tunde.id).id,
      })
      await write(ada.id)
      await expect(row()).resolves.toMatchObject({
        leadUserId: ada.id,
        calendarKey: ada.id,
        googleEventId: event(ada.id).id,
      })
    })

    it.each(['decline', 'removal', 'single-copy cancellation'] as const)(
      'revokes notes on %s, then grants a confirmed join',
      async (operation) => {
        const { ada, tunde, event, write, save, document, decline } =
          await setup(testDb.db)
        await write(ada.id)
        await write(tunde.id)
        await save()
        const original = await document()
        if (operation === 'decline') await write(tunde.id, decline(tunde.id))
        else if (operation === 'removal')
          await write(
            ada.id,
            event(ada.id, {
              attendees: [
                { email: ada.email, self: true, responseStatus: 'accepted' },
              ],
            }),
          )
        else
          await write(tunde.id, { id: event(tunde.id).id, status: 'cancelled' })
        await expect(document()).resolves.toMatchObject({
          id: original?.id,
          scope: membersScope([ada.id]),
        })
        await write(ada.id)
        await write(tunde.id)
        await expect(document()).resolves.toMatchObject({
          id: original?.id,
          scope: membersScope([ada.id, tunde.id]),
        })
      },
    )

    it('keeps notes, row and link when the whole meeting is cancelled', async () => {
      const {
        ada,
        tunde,
        third,
        read,
        event,
        write,
        save,
        document,
        rows,
        noteLinks,
      } = await setup(testDb.db)
      await write(ada.id)
      await save()
      const original = await document()
      await write(ada.id, { id: event(ada.id).id, status: 'cancelled' })
      await expect(document()).resolves.toMatchObject({
        id: original?.id,
        body: original?.body,
        scope: original?.scope,
      })
      if (!original) throw new Error('Expected private notes')
      expect(await read(original.id, tunde.id)).toMatchObject({
        body: original.body,
      })
      expect(await read(original.id, third.id)).toBeNull()
      await expect(rows()).resolves.toHaveLength(1)
      await expect(noteLinks()).resolves.toEqual([original?.id])
    })

    it('expires notes access when an incomplete guest list can no longer confirm a member', async () => {
      const {
        db,
        workspaceId,
        brain,
        ada,
        tunde,
        event,
        write,
        save,
        document,
      } = await setup(testDb.db)
      const hidden = (id: string) =>
        event(id, {
          organizer: { email: 'external@example.test' },
          guestsCanSeeOtherGuests: false,
        })
      await write(ada.id, hidden(ada.id))
      await write(tunde.id, hidden(tunde.id))
      await save()
      await expect(document()).resolves.toMatchObject({
        scope: membersScope([ada.id, tunde.id]),
      })
      await db
        .update(calendarSyncState)
        .set({ lastSyncedAt: new Date(Date.now() - 25 * 60 * 60 * 1000) })
        .where(
          and(
            eq(calendarSyncState.workspaceId, workspaceId),
            eq(calendarSyncState.userId, tunde.id),
          ),
        )
      await Effect.runPromise(
        expireMeetingAccess(db).pipe(Effect.provideService(Brain, brain)),
      )
      await expect(document()).resolves.toMatchObject({
        scope: membersScope([ada.id]),
      })
    })

    it('deletes notes and their row with a Meeting', async () => {
      const { ada, tunde, event, write, save, document, meeting, rows } =
        await setup(testDb.db)
      await write(ada.id)
      await save()
      const declined = event(ada.id, {
        attendees: [ada, tunde].map(({ email }) => ({
          email,
          self: email === ada.email,
          responseStatus: 'declined',
        })),
      })
      await write(ada.id, declined)
      await expect(meeting()).resolves.toBeNull()
      await expect(document()).resolves.toBeNull()
      await expect(rows()).resolves.toEqual([])
      await write(ada.id, declined)
      await expect(document()).resolves.toBeNull()
    })

    it('keeps a shared file for the other Meeting when one Meeting is deleted', async () => {
      const {
        ada,
        tunde,
        third,
        event,
        write,
        save,
        document,
        meeting,
        rows,
        noteLinks,
      } = await setup(testDb.db)
      await write(ada.id)
      await save()
      const secondUid = randomUUID()
      await write(
        third.id,
        event(third.id, {
          iCalUID: secondUid,
          organizer: { email: third.email, self: true },
          attendees: [{ email: tunde.email, responseStatus: 'accepted' }],
        }),
      )
      const shared = await document()
      expect(shared?.scope).toEqual(membersScope([tunde.id]))
      await write(
        ada.id,
        event(ada.id, {
          attendees: [ada, tunde].map(({ email }) => ({
            email,
            self: email === ada.email,
            responseStatus: 'declined',
          })),
        }),
      )
      await expect(meeting()).resolves.toBeNull()
      expect((await rows()).map((value) => value.meetingKey)).toEqual([
        `gcal:${secondUid}`,
      ])
      await expect(document()).resolves.toMatchObject({
        id: shared?.id,
        body: shared?.body,
        scope: membersScope([tunde.id, third.id]),
      })
      await expect(noteLinks(`gcal:${secondUid}`)).resolves.toEqual([
        shared?.id,
      ])
    })

    it('retires a reservation whose Meeting never published', async () => {
      const { db, ada, tunde, key, event, write, save, document, row, rows } =
        await setup(testDb.db)
      await write(ada.id)
      const abandonedUid = randomUUID()
      const abandoned = event(ada.id, {
        iCalUID: abandonedUid,
        attendees: [ada, tunde].map(({ email }) => ({
          email,
          self: email === ada.email,
          responseStatus: 'declined',
        })),
      })
      // A Calendar writer reserved the file, then stopped before its Meeting.
      await db.insert(meetingNotes).values({
        ...(await row()),
        meetingKey: `gcal:${abandonedUid}`,
        googleEventId: abandoned.id,
      })
      await save()
      await expect(document()).resolves.toBeNull()
      await write(ada.id, abandoned)
      expect((await rows()).map((value) => value.meetingKey)).toEqual([key])
      await save()
      await expect(document()).resolves.toMatchObject({
        body: 'Decisions\nNext steps\n',
        scope: membersScope([ada.id, tunde.id]),
      })
    })

    it('skips fetched text when the reading member was removed before save', async () => {
      const { ada, tunde, write, save, document, decline } = await setup(
        testDb.db,
      )
      await write(ada.id)
      await save()
      await write(tunde.id, decline(tunde.id))
      await expect(
        save({
          memberId: tunde.id,
          text: 'Must never be saved',
          modifiedTime: editedModifiedTime,
        }),
      ).resolves.toEqual({ kind: 'skipped', reason: 'reader_ineligible' })
      await expect(document()).resolves.toMatchObject({
        body: 'Decisions\nNext steps\n',
        scope: membersScope([ada.id]),
      })
    })

    it.each(['placeholder creation', 'text save'] as const)(
      'fences a removal during %s',
      async (boundary) => {
        const { brain, ada, tunde, write, save, document, decline, read } =
          await setup(testDb.db)
        await write(ada.id)
        if (boundary === 'text save') await save()
        let interleaved = false
        const writer: BrainShape = {
          ...brain,
          addItem: (...args) =>
            Effect.gen(function* () {
              if (
                !interleaved &&
                args[0].type === 'document' &&
                (boundary === 'placeholder creation'
                  ? args[0].body === ''
                  : args[0].body === 'Fetched private text')
              ) {
                interleaved = true
                if (boundary === 'placeholder creation') {
                  const placeholder = yield* brain.addItem(...args)
                  yield* Effect.promise(() =>
                    write(tunde.id, decline(tunde.id)),
                  )
                  return placeholder
                }
                yield* Effect.promise(() => write(tunde.id, decline(tunde.id)))
              }
              return yield* brain.addItem(...args)
            }),
        }
        await save({
          memberId: tunde.id,
          text: 'Fetched private text',
          modifiedTime: editedModifiedTime,
          writer,
        })
        expect(interleaved).toBe(true)
        const saved = await document()
        // Narrowing the placeholder to readers it already had leaves nobody,
        // so it is deleted before the Meeting removes Tunde.
        if (boundary === 'placeholder creation') expect(saved).toBeNull()
        else {
          expect(saved?.body).toBe('Decisions\nNext steps\n')
          expect(saved?.scope).toEqual(membersScope([ada.id]))
          if (saved === null)
            throw new Error('Missing document after restriction')
          await expect(read(saved.id, tunde.id)).resolves.toBeNull()
        }
      },
    )

    it('cannot fill a placeholder when removal completed before its insert', async () => {
      const { brain, ada, tunde, write, save, document, decline } = await setup(
        testDb.db,
      )
      await write(ada.id)
      let interleaved = false
      const writer: BrainShape = {
        ...brain,
        addItem: (...args) =>
          Effect.gen(function* () {
            if (
              !interleaved &&
              args[0].type === 'document' &&
              args[0].body === ''
            ) {
              interleaved = true
              yield* Effect.promise(() => write(tunde.id, decline(tunde.id)))
            }
            return yield* brain.addItem(...args)
          }),
      }
      await expect(
        save({ memberId: tunde.id, text: 'Fetched while invited', writer }),
      ).resolves.toEqual({ kind: 'skipped', reason: 'reader_ineligible' })
      expect(interleaved).toBe(true)
      // The placeholder was scoped to Tunde alone, so it must not outlive the
      // save that can no longer fill it.
      await expect(document()).resolves.toBeNull()
      await write(ada.id, decline(ada.id))
      await save({ text: 'Current audience only' })
      await expect(document()).resolves.toMatchObject({
        body: 'Current audience only',
        scope: membersScope([ada.id]),
      })
    })

    it('leaves another reader’s placeholder when a removed reader’s save is skipped', async () => {
      const {
        brain,
        workspaceId,
        fileId,
        ada,
        tunde,
        write,
        save,
        document,
        decline,
      } = await setup(testDb.db)
      await write(ada.id)
      await write(tunde.id, decline(tunde.id))
      // Ada's save has inserted its placeholder and is about to fill it.
      await Effect.runPromise(
        brain.addItem(
          {
            tenantId: workspaceId,
            kind: Kind.make('note'),
            type: 'document',
            label: 'Meeting notes',
            body: '',
            canonical: { type: 'gdrive', value: `gdrive:${fileId}` },
            scope: membersScope([ada.id]),
            origin: {
              actor: { _tag: 'Human', userId: ada.id },
              at: DateTime.makeUnsafe(new Date()),
            },
          },
          { ifRevision: null },
        ),
      )
      const placeholder = await document()
      await expect(
        save({ memberId: tunde.id, text: 'Fetched while invited' }),
      ).resolves.toEqual({ kind: 'skipped', reason: 'reader_ineligible' })
      await expect(document()).resolves.toMatchObject({
        id: placeholder?.id,
        revision: placeholder?.revision,
      })
    })

    it('does not save a fetched document after its attachment row is removed', async () => {
      const { db, brain, workspaceId, ada, event, write, save, document, row } =
        await setup(testDb.db)
      await write(ada.id)
      await save()
      const fetchedRow = await row()
      await write(ada.id, event(ada.id, { attachments: [] }))
      await expect(
        Effect.runPromise(
          saveMeetingNotes(
            { db, brain, workspaceId },
            {
              row: fetchedRow,
              memberId: ada.id,
              name: 'Planning - Notes by Gemini',
              text: 'Detached private text',
              modifiedTime: editedModifiedTime,
            },
          ),
        ),
      ).resolves.toEqual({ kind: 'skipped', reason: 'audience_empty' })
      await expect(document()).resolves.toBeNull()
    })

    it('skips and unlinks a save from an attachment being removed', async () => {
      const {
        db,
        workspaceId,
        ada,
        tunde,
        third,
        key,
        event,
        write,
        save,
        document,
        noteLinks,
      } = await setup(testDb.db)
      await write(ada.id)
      await save()
      const secondUid = randomUUID()
      await write(
        third.id,
        event(third.id, {
          iCalUID: secondUid,
          organizer: { email: third.email, self: true },
          attendees: [{ email: tunde.email, responseStatus: 'accepted' }],
        }),
      )
      const shared = await document()
      // A Calendar writer committed the detach, then stopped before reconciling.
      await db
        .update(meetingNotes)
        .set({ detaching: true })
        .where(
          and(
            eq(meetingNotes.workspaceId, workspaceId),
            eq(meetingNotes.meetingKey, key),
          ),
        )
      await expect(
        save({
          text: 'Detached private text',
          modifiedTime: editedModifiedTime,
        }),
      ).resolves.toEqual({ kind: 'skipped', reason: 'reader_ineligible' })
      await expect(document()).resolves.toMatchObject({
        id: shared?.id,
        body: shared?.body,
      })
      await expect(noteLinks()).resolves.toEqual([])
      await expect(noteLinks(`gcal:${secondUid}`)).resolves.toEqual([
        shared?.id,
      ])
    })

    it('restarts a skipped save whose stale detach unlink landed after a reattach', async () => {
      const {
        brain,
        db,
        workspaceId,
        ada,
        tunde,
        third,
        key,
        event,
        write,
        save,
        document,
        meeting,
        noteLinks,
      } = await setup(testDb.db)
      await write(ada.id)
      await save()
      const secondUid = randomUUID()
      await write(
        third.id,
        event(third.id, {
          iCalUID: secondUid,
          organizer: { email: third.email, self: true },
          attendees: [{ email: tunde.email, responseStatus: 'accepted' }],
        }),
      )
      await db
        .update(meetingNotes)
        .set({ detaching: true })
        .where(
          and(
            eq(meetingNotes.workspaceId, workspaceId),
            eq(meetingNotes.meetingKey, key),
          ),
        )
      const detached = await meeting()
      let reattached = false
      const writer: BrainShape = {
        ...brain,
        unlinkItems: (...args) =>
          Effect.gen(function* () {
            if (!reattached && args[0].from === detached?.id) {
              reattached = true
              // The lead's next save attaches the file again and links it.
              yield* Effect.promise(() => write(ada.id))
              const links = yield* Effect.promise(() => noteLinks())
              expect(links).toHaveLength(1)
            }
            return yield* brain.unlinkItems(...args)
          }),
      }
      await expect(
        save({
          text: 'Saved after reattach',
          modifiedTime: editedModifiedTime,
          writer,
        }),
      ).resolves.toEqual({ kind: 'saved' })
      expect(reattached).toBe(true)
      const saved = await document()
      expect(saved?.body).toBe('Saved after reattach')
      await expect(noteLinks()).resolves.toEqual([saved?.id])
      await expect(noteLinks(`gcal:${secondUid}`)).resolves.toEqual([saved?.id])
    })

    it('keeps the newer body and checkpoint when an older export saves late', async () => {
      const { ada, write, save, document, row } = await setup(testDb.db)
      await write(ada.id)
      await save({ text: 'Edited\nnotes', modifiedTime: editedModifiedTime })
      await expect(save({ text: 'Older export' })).resolves.toEqual({
        kind: 'saved',
      })
      await expect(document()).resolves.toMatchObject({ body: 'Edited\nnotes' })
      await expect(row()).resolves.toMatchObject({
        modifiedTime: editedModifiedTime,
      })
    })

    it.each(['restriction', 'deletion'] as const)(
      'revokes notes before a failure after the Meeting %s, then repairs on retry',
      async (operation) => {
        const {
          brain,
          ada,
          tunde,
          event,
          write,
          save,
          document,
          decline,
          read,
        } = await setup(testDb.db)
        await write(ada.id)
        await save()
        const original = await document()
        if (original === null) throw new Error('Missing notes Document')
        let written = false
        const wrote = Effect.sync(() => {
          written = true
        })
        const broken: BrainShape = {
          ...brain,
          addItem: (...args) =>
            brain
              .addItem(...args)
              .pipe(
                Effect.tap(() =>
                  args[0].type === 'meeting' ? wrote : Effect.void,
                ),
              ),
          deleteMeeting: (...args) =>
            brain.deleteMeeting(...args).pipe(Effect.tap(() => wrote)),
          readNoteByCanonicalKey: (input) =>
            written && input.type === 'document'
              ? Effect.fail(
                  new HelixError({
                    message: 'Injected notes read failure',
                    status: 503,
                  }),
                )
              : brain.readNoteByCanonicalKey(input),
        }
        const copy =
          operation === 'restriction'
            ? decline(ada.id)
            : event(ada.id, {
                attendees: [ada, tunde].map(({ email }) => ({
                  email,
                  self: email === ada.email,
                  responseStatus: 'declined',
                })),
              })
        await expect(write(ada.id, copy, broken)).rejects.toBeInstanceOf(
          HelixError,
        )
        expect(written).toBe(true)
        await expect(read(original.id, tunde.id)).resolves.toBeNull()
        await write(ada.id, copy)
        const repaired = await document()
        expect(repaired === null).toBe(operation === 'deletion')
        expect(repaired?.scope ?? null).toEqual(
          operation === 'deletion' ? null : membersScope([ada.id]),
        )
      },
    )

    it('keeps a removed member out when a refresh saves between narrowing and a failed Meeting write', async () => {
      const {
        db,
        workspaceId,
        brain,
        key,
        ada,
        tunde,
        write,
        save,
        document,
        meeting,
        decline,
        read,
      } = await setup(testDb.db)
      await write(ada.id)
      await save()
      let failed = false
      const broken: BrainShape = {
        ...brain,
        addItem: (...args) =>
          Effect.gen(function* () {
            if (args[0].type !== 'meeting') return yield* brain.addItem(...args)
            // The refresh reads the narrowed Document but the old Meeting.
            yield* Effect.promise(() =>
              save({
                text: 'Concurrent refresh',
                modifiedTime: editedModifiedTime,
              }),
            )
            failed = true
            return yield* Effect.fail(
              new HelixError({
                message: 'Injected Meeting write failure',
                status: 503,
              }),
            )
          }),
      }
      await expect(
        write(ada.id, decline(ada.id), broken),
      ).rejects.toBeInstanceOf(HelixError)
      expect(failed).toBe(true)
      expect((await meeting())?.scope).toEqual(membersScope([ada.id, tunde.id]))
      const refreshed = await document()
      if (refreshed === null) throw new Error('Missing notes Document')
      expect(refreshed.body).toBe('Concurrent refresh')
      await expect(read(refreshed.id, tunde.id)).resolves.toBeNull()
      await expect(read(refreshed.id, ada.id)).resolves.not.toBeNull()
      // The pending audience outlives the failed write.
      await save({
        text: 'Later refresh',
        modifiedTime: '2026-12-03T15:00:00Z',
      })
      await expect(read(refreshed.id, tunde.id)).resolves.toBeNull()

      await write(ada.id, decline(ada.id))
      const [fence] = await db
        .select({ pending: calendarMeeting.pendingUserIds })
        .from(calendarMeeting)
        .where(
          and(
            eq(calendarMeeting.workspaceId, workspaceId),
            eq(calendarMeeting.meetingKey, key),
          ),
        )
      expect(fence?.pending).toBeNull()
      await expect(document()).resolves.toMatchObject({
        scope: membersScope([ada.id]),
      })
    })

    it('restores a kept member once a save after a failed restriction clears its pending audience', async () => {
      const {
        db,
        workspaceId,
        brain,
        key,
        ada,
        tunde,
        write,
        save,
        document,
        decline,
        read,
      } = await setup(testDb.db)
      await write(ada.id)
      await save()
      const broken: BrainShape = {
        ...brain,
        addItem: (...args) =>
          args[0].type === 'meeting'
            ? Effect.fail(
                new HelixError({
                  message: 'Injected Meeting write failure',
                  status: 503,
                }),
              )
            : brain.addItem(...args),
      }
      await expect(
        write(ada.id, decline(ada.id), broken),
      ).rejects.toBeInstanceOf(HelixError)
      const original = await document()
      if (original === null) throw new Error('Missing notes Document')
      await expect(read(original.id, tunde.id)).resolves.toBeNull()

      // The retry finds tunde still invited, so it keeps the Meeting's audience.
      await write(ada.id)
      const [fence] = await db
        .select({ pending: calendarMeeting.pendingUserIds })
        .from(calendarMeeting)
        .where(
          and(
            eq(calendarMeeting.workspaceId, workspaceId),
            eq(calendarMeeting.meetingKey, key),
          ),
        )
      expect(fence?.pending).toBeNull()
      await expect(document()).resolves.toMatchObject({
        scope: membersScope([ada.id, tunde.id]),
      })
      await expect(read(original.id, tunde.id)).resolves.not.toBeNull()
    })

    it('narrows a shared file before a Meeting that attaches it publishes', async () => {
      const { brain, ada, tunde, third, event, write, save, document, read } =
        await setup(testDb.db)
      await write(ada.id)
      await save()
      const original = await document()
      if (original === null) throw new Error('Missing notes Document')
      const attendees = [tunde, third].map(({ id, email }) => ({
        email,
        self: id === tunde.id,
        responseStatus: 'accepted',
      }))
      const second = event(tunde.id, {
        iCalUID: randomUUID(),
        organizer: { email: tunde.email, self: true },
        attendees,
      })
      let written = false
      const broken: BrainShape = {
        ...brain,
        addItem: (...args) =>
          brain.addItem(...args).pipe(
            Effect.tap(() =>
              args[0].type === 'meeting'
                ? Effect.sync(() => {
                    written = true
                  })
                : Effect.void,
            ),
          ),
        readNoteByCanonicalKey: (input) =>
          written && input.type === 'document'
            ? Effect.fail(
                new HelixError({
                  message: 'Injected notes read failure',
                  status: 503,
                }),
              )
            : brain.readNoteByCanonicalKey(input),
      }
      await expect(write(tunde.id, second, broken)).rejects.toBeInstanceOf(
        HelixError,
      )
      expect(written).toBe(true)
      await expect(read(original.id, ada.id)).resolves.toBeNull()
      await expect(read(original.id, tunde.id)).resolves.not.toBeNull()

      await write(tunde.id, second)
      await expect(document()).resolves.toMatchObject({
        scope: membersScope([tunde.id]),
      })
    })

    it('narrows a shared file before a retried attach publishes its Meeting', async () => {
      const { brain, ada, tunde, third, event, write, save, document, read } =
        await setup(testDb.db)
      await write(ada.id)
      await save()
      const original = await document()
      if (original === null) throw new Error('Missing notes Document')
      const second = event(tunde.id, {
        iCalUID: randomUUID(),
        organizer: { email: tunde.email, self: true },
        attendees: [tunde, third].map(({ id, email }) => ({
          email,
          self: id === tunde.id,
          responseStatus: 'accepted',
        })),
      })
      // The attach commits its reservation and pending audience, then fails
      // before it narrows notes.
      const failing: BrainShape = {
        ...brain,
        readNoteByCanonicalKey: (input) =>
          input.type !== 'document'
            ? brain.readNoteByCanonicalKey(input)
            : Effect.fail(
                new HelixError({
                  message: 'Injected notes read failure',
                  status: 503,
                }),
              ),
      }
      await expect(write(tunde.id, second, failing)).rejects.toBeInstanceOf(
        HelixError,
      )
      await expect(read(original.id, ada.id)).resolves.not.toBeNull()

      let readableAtPublish: unknown
      const watching: BrainShape = {
        ...brain,
        addItem: (...args) =>
          Effect.gen(function* () {
            if (args[0].type === 'meeting')
              readableAtPublish = yield* Effect.promise(() =>
                read(original.id, ada.id),
              )
            return yield* brain.addItem(...args)
          }),
      }
      await write(tunde.id, second, watching)
      expect(readableAtPublish).toBeNull()
      await expect(document()).resolves.toMatchObject({
        scope: membersScope([tunde.id]),
      })
    })

    it('keeps an in-flight pending audience when a guest saves the Meeting unchanged', async () => {
      const context = await setup(testDb.db)
      const {
        db,
        workspaceId,
        brain,
        key,
        ada,
        tunde,
        third,
        write,
        save,
        document,
        read,
      } = context
      const invite =
        (people: readonly { id: string; email: string }[]) =>
        (userId: string) =>
          context.event(userId, {
            attendees: people.map(({ id, email }) => ({
              email,
              self: id === userId,
              responseStatus: 'accepted',
            })),
          })
      const everyone = invite([ada, tunde, third])
      const kept = invite([ada, third])
      await write(ada.id, everyone(ada.id))
      await write(third.id, everyone(third.id))
      await save()
      const original = await document()
      if (original === null) throw new Error('Missing notes Document')
      const fence = async () => {
        const [found] = await db
          .select({ pending: calendarMeeting.pendingUserIds })
          .from(calendarMeeting)
          .where(
            and(
              eq(calendarMeeting.workspaceId, workspaceId),
              eq(calendarMeeting.meetingKey, key),
            ),
          )
        return found?.pending ?? null
      }

      let during: { pending: string[] | null; tunde: unknown } | undefined
      const organizer: BrainShape = {
        ...brain,
        addItem: (...args) =>
          Effect.gen(function* () {
            if (args[0].type === 'meeting' && during === undefined) {
              // The guest's copy changed too; its save keeps the Meeting.
              yield* Effect.promise(() => write(third.id, kept(third.id)))
              during = yield* Effect.promise(async () => ({
                pending: await fence(),
                tunde: await read(original.id, tunde.id),
              }))
            }
            return yield* brain.addItem(...args)
          }),
      }
      await write(ada.id, kept(ada.id), organizer)

      expect([...(during?.pending ?? [])].sort()).toEqual(
        [ada.id, third.id].sort(),
      )
      expect(during?.tunde).toBeNull()
      await expect(fence()).resolves.toBeNull()
      await expect(read(original.id, tunde.id)).resolves.toBeNull()
      await expect(read(original.id, third.id)).resolves.not.toBeNull()
    })

    it('restarts a notes save when its Meeting is deleted before linking', async () => {
      const { brain, ada, write, save, meeting, document, noteLinks } =
        await setup(testDb.db)
      await write(ada.id)
      let deleted = false
      const writer: BrainShape = {
        ...brain,
        linkItems: (...args) =>
          Effect.gen(function* () {
            if (!deleted) {
              deleted = true
              const item = yield* Effect.promise(() => meeting())
              if (item !== null)
                yield* brain.deleteMeeting({
                  tenantId: item.tenantId,
                  itemId: item.id,
                  ifRevision: item.revision ?? '',
                })
            }
            return yield* brain.linkItems(...args)
          }),
      }
      await expect(save({ writer })).resolves.toEqual({
        kind: 'skipped',
        reason: 'audience_empty',
      })
      expect(deleted).toBe(true)
      await expect(meeting()).resolves.toBeNull()
      await expect(document()).resolves.toBeNull()
      await expect(noteLinks()).resolves.toEqual([])
    })

    it('keeps the version and notes revision when the lead saves unchanged attachments', async () => {
      const { db, workspaceId, key, ada, write, save, document, row } =
        await setup(testDb.db)
      await write(ada.id)
      await save()
      const version = () =>
        db
          .select({ version: calendarMeeting.version })
          .from(calendarMeeting)
          .where(
            and(
              eq(calendarMeeting.workspaceId, workspaceId),
              eq(calendarMeeting.meetingKey, key),
            ),
          )
      const before = await version()
      const saved = await document()
      await write(ada.id)
      await expect(version()).resolves.toEqual(before)
      await expect(document()).resolves.toMatchObject({
        revision: saved?.revision,
      })
      await expect(row()).resolves.toMatchObject({
        occurredAt: new Date('2026-12-01T14:00:00Z'),
      })
    })

    it('unlinks and deletes a detached document before removing its row', async () => {
      const { ada, event, write, save, document, rows, noteLinks } =
        await setup(testDb.db)
      await write(ada.id)
      await save()
      await write(ada.id, event(ada.id, { attachments: [] }))
      await expect(document()).resolves.toBeNull()
      await expect(rows()).resolves.toEqual([])
      await expect(noteLinks()).resolves.toEqual([])
    })

    it('uses the audience intersection for a file on two Meetings and widens after detach', async () => {
      const {
        ada,
        tunde,
        third,
        event,
        fileId,
        write,
        save,
        document,
        noteLinks,
        rows,
      } = await setup(testDb.db)
      await write(ada.id)
      await save()
      const secondUid = randomUUID()
      const second = event(ada.id, {
        iCalUID: secondUid,
        attendees: [ada, third].map(({ id, email }) => ({
          email,
          self: id === ada.id,
          responseStatus: 'accepted',
        })),
      })
      await write(ada.id, second)
      await expect(document()).resolves.toMatchObject({
        scope: membersScope([ada.id]),
      })
      const saved = await document()
      await expect(noteLinks(`gcal:${secondUid}`)).resolves.toEqual([saved?.id])
      expect((await rows()).map((value) => value.fileId)).toEqual([
        fileId,
        fileId,
      ])
      await write(ada.id, { ...second, attachments: [] })
      await expect(document()).resolves.toMatchObject({
        id: saved?.id,
        scope: membersScope([ada.id, tunde.id]),
      })
    })

    it('rejects a stale detach widening once a reattach has narrowed notes', async () => {
      const { brain, ada, tunde, third, event, write, save, document, read } =
        await setup(testDb.db)
      await write(ada.id)
      await save()
      const second = event(ada.id, {
        iCalUID: randomUUID(),
        attendees: [ada, third].map(({ id, email }) => ({
          email,
          self: id === ada.id,
          responseStatus: 'accepted',
        })),
      })
      await write(ada.id, second)
      const seen: { write?: string; scope?: unknown; tundeReads?: boolean } = {}
      const stale: BrainShape = {
        ...brain,
        addItem: (...args) =>
          Effect.gen(function* () {
            if (seen.write !== undefined || args[0].type !== 'document')
              return yield* brain.addItem(...args)
            // The detach has read the ledger and is about to widen notes.
            yield* Effect.promise(() => write(ada.id, second))
            const result = yield* Effect.result(brain.addItem(...args))
            seen.write =
              result._tag === 'Success' ? 'saved' : result.failure._tag
            const current = yield* Effect.promise(() => document())
            seen.scope = current?.scope
            seen.tundeReads =
              current !== null &&
              (yield* Effect.promise(() => read(current.id, tunde.id))) !== null
            return yield* result._tag === 'Success'
              ? Effect.succeed(result.success)
              : Effect.fail(result.failure)
          }),
      }
      // The detach save retries its own plan afterwards, which is newer.
      await write(ada.id, { ...second, attachments: [] }, stale)
      expect(seen).toEqual({
        write: 'WriteConflict',
        scope: membersScope([ada.id]),
        tundeReads: false,
      })
    })

    it('accepts a reader in the source Meeting while keeping a shared file limited to the intersection', async () => {
      const { ada, tunde, third, event, write, save, document, read } =
        await setup(testDb.db)
      await write(ada.id)
      await save()
      const original = await document()
      await write(
        third.id,
        event(third.id, {
          iCalUID: randomUUID(),
          organizer: { email: third.email, self: true },
          attendees: [{ email: tunde.email, responseStatus: 'accepted' }],
        }),
      )
      await expect(
        save({
          memberId: ada.id,
          text: 'Updated through source attendee',
          modifiedTime: editedModifiedTime,
        }),
      ).resolves.toEqual({ kind: 'saved' })
      const saved = await document()
      expect(saved).toMatchObject({
        id: original?.id,
        body: 'Updated through source attendee',
        scope: membersScope([tunde.id]),
        origin: { actor: { _tag: 'Human', userId: ada.id } },
      })
      if (saved === null) throw new Error('Missing shared notes')
      await expect(read(saved.id, ada.id)).resolves.toBeNull()
      await expect(read(saved.id, third.id)).resolves.toBeNull()
      await expect(read(saved.id, tunde.id)).resolves.not.toBeNull()
    })

    it('retires the ledger on retry after a crash immediately after Document deletion', async () => {
      const { brain, ada, tunde, event, write, save, document, row, rows } =
        await setup(testDb.db)
      await write(ada.id)
      await save()
      const broken: BrainShape = {
        ...brain,
        deleteMeetingNotes: (...args) =>
          Effect.gen(function* () {
            yield* brain.deleteMeetingNotes(...args)
            return yield* Effect.fail(
              new HelixError({ message: 'Injected crash after deletion' }),
            )
          }),
      }
      const declined = event(ada.id, {
        attendees: [ada, tunde].map(({ email }) => ({
          email,
          self: email === ada.email,
          responseStatus: 'declined',
        })),
      })
      await expect(write(ada.id, declined, broken)).rejects.toBeInstanceOf(
        HelixError,
      )
      await expect(document()).resolves.toBeNull()
      await expect(row()).resolves.toMatchObject({
        modifiedTime: firstModifiedTime,
        detaching: true,
      })
      await write(ada.id, declined)
      await expect(rows()).resolves.toEqual([])
      await write(ada.id)
      await expect(row()).resolves.toMatchObject({
        modifiedTime: null,
        detaching: false,
      })
      await save()
      await expect(document()).resolves.toMatchObject({
        body: 'Decisions\nNext steps\n',
        scope: membersScope([ada.id, tunde.id]),
      })
    })

    it('fills an unfinished placeholder after deletion left an older modification timestamp', async () => {
      const { brain, workspaceId, ada, write, save, document, row } =
        await setup(testDb.db)
      await write(ada.id)
      await save()
      const previous = await document()
      if (previous?.revision === undefined)
        throw new Error('Missing saved document revision')
      await Effect.runPromise(
        brain.deleteMeetingNotes({
          tenantId: workspaceId,
          itemId: previous.id,
          ifRevision: previous.revision,
        }),
      )
      const broken: BrainShape = {
        ...brain,
        addItem: (...args) =>
          Effect.gen(function* () {
            const saved = yield* brain.addItem(...args)
            if (args[0].type === 'document' && args[0].body === '')
              return yield* Effect.fail(
                new HelixError({
                  message: 'Injected crash after placeholder insert',
                }),
              )
            return saved
          }),
      }
      await expect(save({ writer: broken })).rejects.toBeInstanceOf(HelixError)
      await expect(row()).resolves.toMatchObject({
        modifiedTime: firstModifiedTime,
      })
      const placeholder = await document()
      expect(placeholder).toMatchObject({ label: 'Meeting notes', body: '' })
      await save({ text: 'Restored by another export' })
      await expect(document()).resolves.toMatchObject({
        id: placeholder?.id,
        body: 'Restored by another export',
      })
    })

    it('repairs a stale HAS_NOTES link even after its attachment row was removed', async () => {
      const {
        brain,
        workspaceId,
        ada,
        tunde,
        third,
        event,
        write,
        save,
        document,
        meeting,
        noteLinks,
      } = await setup(testDb.db)
      await write(ada.id)
      await save()
      const secondUid = randomUUID()
      await write(
        third.id,
        event(third.id, {
          iCalUID: secondUid,
          organizer: { email: third.email, self: true },
          attendees: [{ email: tunde.email, responseStatus: 'accepted' }],
        }),
      )
      const detached = event(ada.id, { attachments: [] })
      await write(ada.id, detached)
      const firstMeeting = await meeting()
      const shared = await document()
      if (firstMeeting === null || shared === null)
        throw new Error('Missing link endpoints')
      await Effect.runPromise(
        brain.linkItems({
          tenantId: workspaceId,
          from: firstMeeting.id,
          to: shared.id,
          edge: 'HAS_NOTES',
          actor: { _tag: 'Human', userId: ada.id },
        }),
      )
      await expect(noteLinks()).resolves.toEqual([shared.id])
      await write(ada.id, detached)
      await expect(noteLinks()).resolves.toEqual([])
      await expect(noteLinks(`gcal:${secondUid}`)).resolves.toEqual([shared.id])
      await expect(document()).resolves.toMatchObject({
        id: shared.id,
        scope: membersScope([tunde.id, third.id]),
      })
    })

    it('deletes a shared file when Meetings have no audience in common', async () => {
      const { ada, tunde, third, event, write, save, document, rows } =
        await setup(testDb.db)
      await write(ada.id)
      await save()
      await write(
        third.id,
        event(third.id, {
          iCalUID: randomUUID(),
          organizer: { email: third.email, self: true },
          attendees: [{ email: tunde.email, responseStatus: 'declined' }],
        }),
      )
      await expect(document()).resolves.toBeNull()
      expect((await rows()).map((value) => value.modifiedTime)).toEqual([
        null,
        null,
      ])
    })

    it('keeps shared notes when another Meeting predates attendee lists', async () => {
      const { workspaceId, ada, third, event, write, save, document, read } =
        await setup(testDb.db)
      await write(ada.id)
      await save()
      const other = randomUUID()
      await write(
        third.id,
        event(third.id, {
          iCalUID: other,
          organizer: { email: third.email, self: true },
          attendees: [{ email: ada.email, responseStatus: 'accepted' }],
        }),
      )
      const shared = await document()
      if (shared === null) throw new Error('Missing notes Document')
      expect(shared.scope).toEqual(membersScope([ada.id]))
      await forgetAttendees(workspaceId, `gcal:${other}`)
      await write(ada.id)
      await expect(document()).resolves.toMatchObject({
        id: shared.id,
        scope: membersScope([ada.id]),
      })
      await expect(read(shared.id, ada.id)).resolves.not.toBeNull()
    })

    it('keeps every attendee when a guest saves a Meeting that predates attendee lists', async () => {
      const { workspaceId, key, ada, tunde, write, meeting } = await setup(
        testDb.db,
      )
      await write(ada.id)
      await write(tunde.id)
      await forgetAttendees(workspaceId, key)
      expect((await meeting())?.attendeeUserIds).toBeUndefined()
      await write(tunde.id)
      expect((await meeting())?.scope).toEqual(
        membersScope([ada.id, tunde.id].sort()),
      )
    })

    it('a saved reservation narrows an in-flight save before the second Meeting is written', async () => {
      const { brain, ada, third, event, write, save, document } = await setup(
        testDb.db,
      )
      await write(ada.id)
      await save()
      let interleaved = false
      const writer: BrainShape = {
        ...brain,
        addItem: (...args) =>
          Effect.gen(function* () {
            if (args[0].type === 'meeting') {
              interleaved = true
              yield* Effect.promise(() => save({ text: 'Concurrent fetch' }))
              expect(
                yield* readNotesDocument(
                  brain,
                  args[0].tenantId,
                  event(ada.id).attachments?.[0]?.fileId ?? '',
                ),
              ).toBeNull()
            }
            return yield* brain.addItem(...args)
          }),
      }
      await write(
        third.id,
        event(third.id, {
          iCalUID: randomUUID(),
          organizer: { email: third.email, self: true },
          attendees: [{ email: 'external@example.test' }],
        }),
        writer,
      )
      expect(interleaved).toBe(true)
      await expect(document()).resolves.toBeNull()
    })

    it('fences a save read before another Meeting attaches the same file', async () => {
      const { brain, ada, third, event, write, save, document } = await setup(
        testDb.db,
      )
      await write(ada.id)
      await save()
      let interleaved = false
      const writer: BrainShape = {
        ...brain,
        addItem: (...args) =>
          Effect.gen(function* () {
            if (
              !interleaved &&
              args[0].type === 'document' &&
              args[0].body === 'Outdated audience'
            ) {
              interleaved = true
              yield* Effect.promise(() =>
                write(
                  third.id,
                  event(third.id, {
                    iCalUID: randomUUID(),
                    organizer: { email: third.email, self: true },
                    attendees: [{ email: 'external@example.test' }],
                  }),
                ),
              )
            }
            return yield* brain.addItem(...args)
          }),
      }
      await save({
        text: 'Outdated audience',
        modifiedTime: editedModifiedTime,
        writer,
      })
      expect(interleaved).toBe(true)
      await expect(document()).resolves.toBeNull()
    })

    it('retains the last complete version and timestamp when JSON-escaped notes exceed the Helix limit', async () => {
      const { ada, write, save, document, row } = await setup(testDb.db)
      await write(ada.id)
      await save()
      const original = await document()
      await expect(
        save({
          text: '\u0000'.repeat(3 * 1024 * 1024),
          modifiedTime: editedModifiedTime,
        }),
      ).resolves.toEqual({ kind: 'oversized' })
      await expect(document()).resolves.toEqual(original)
      await expect(row()).resolves.toMatchObject({
        modifiedTime: firstModifiedTime,
      })
    })

    it('deletes the placeholder when the first export exceeds the Helix limit', async () => {
      const { ada, write, save, document, noteLinks } = await setup(testDb.db)
      await write(ada.id)
      await expect(
        save({ text: '\u0000'.repeat(3 * 1024 * 1024) }),
      ).resolves.toEqual({ kind: 'oversized' })
      await expect(document()).resolves.toBeNull()
      await expect(noteLinks()).resolves.toEqual([])
    })

    it('retries placeholder cleanup when a restriction moved its revision', async () => {
      const { brain, ada, write, save, document } = await setup(testDb.db)
      await write(ada.id)
      let moved = false
      const writer: BrainShape = {
        ...brain,
        deleteMeetingNotes: (...args) =>
          Effect.gen(function* () {
            if (!moved) {
              moved = true
              // A restricting Meeting save rewrites the empty placeholder.
              const placeholder = yield* Effect.promise(() => document())
              if (placeholder === null) throw new Error('Missing placeholder')
              yield* brain.addItem(
                { ...placeholder, scope: membersScope([ada.id]) },
                { ifRevision: placeholder.revision ?? '' },
              )
            }
            return yield* brain.deleteMeetingNotes(...args)
          }),
      }
      await expect(
        save({ text: '\u0000'.repeat(3 * 1024 * 1024), writer }),
      ).resolves.toEqual({ kind: 'oversized' })
      expect(moved).toBe(true)
      await expect(document()).resolves.toBeNull()
    })

    it('keeps an unfilled placeholder private and unlinked through Meeting saves', async () => {
      const { brain, ada, tunde, write, save, document, noteLinks, read } =
        await setup(testDb.db)
      await write(ada.id)
      const broken: BrainShape = {
        ...brain,
        addItem: (...args) =>
          args[0].type === 'document' && args[0].body !== ''
            ? Effect.fail(
                new HelixError({
                  message: 'Injected fill failure',
                  status: 503,
                }),
              )
            : brain.addItem(...args),
      }
      await expect(save({ writer: broken })).rejects.toBeInstanceOf(HelixError)
      await write(ada.id)
      const placeholder = await document()
      if (placeholder === null) throw new Error('Missing placeholder')
      expect(placeholder.scope).toEqual(membersScope([ada.id]))
      await expect(read(placeholder.id, tunde.id)).resolves.toBeNull()
      await expect(noteLinks()).resolves.toEqual([])
      await save()
      await expect(document()).resolves.toMatchObject({
        scope: membersScope([ada.id, tunde.id]),
      })
      await expect(noteLinks()).resolves.toHaveLength(1)
    })

    it('keeps saved notes for current readers when a wider audience exceeds the Helix limit', async () => {
      const context = await setup(testDb.db)
      const { ada, tunde, third, brain, write, save, document, meeting, read } =
        context
      await write(ada.id)
      await save()
      const original = await document()
      if (original === null) throw new Error('Missing notes Document')
      const writer: BrainShape = {
        ...brain,
        addItem: (...args) =>
          args[0].type === 'document' &&
          args[0].scope?.kind === 'members' &&
          args[0].scope.userIds.includes(third.id)
            ? Effect.fail(
                new MeetingNotesTooLarge(17 * 1024 * 1024, 16 * 1024 * 1024),
              )
            : brain.addItem(...args),
      }
      const invited = context.event(ada.id, {
        attendees: [ada, tunde, third].map(({ id, email }) => ({
          email,
          self: id === ada.id,
          responseStatus: 'accepted',
        })),
      })

      await expect(write(ada.id, invited, writer)).resolves.toEqual({
        kind: 'processed',
      })
      expect((await meeting())?.scope).toEqual(
        membersScope([ada.id, tunde.id, third.id]),
      )
      await expect(document()).resolves.toMatchObject({
        body: original.body,
        scope: membersScope([ada.id, tunde.id]),
      })
      await expect(read(original.id, tunde.id)).resolves.not.toBeNull()
      await expect(read(original.id, third.id)).resolves.toBeNull()
    })

    it('holds no Postgres transaction open across notes reads, writes or links', async () => {
      const { db, brain, ada, write, save, decline } = await setup(testDb.db)
      await write(ada.id)
      const calls = new Set<string>()
      const recorded = <A, E>(name: string, run: () => Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          const result = yield* Effect.promise(() =>
            db.execute<{ count: number }>(sql`
          select count(*)::int as count from pg_stat_activity
          where datname = current_database() and state like 'idle in transaction%'
        `),
          )
          expect(result.rows[0]?.count).toBe(0)
          calls.add(name)
          return yield* run()
        })
      const writer: BrainShape = {
        ...brain,
        readNoteByCanonicalKey: (input) =>
          input.type === 'document'
            ? recorded('read', () => brain.readNoteByCanonicalKey(input))
            : brain.readNoteByCanonicalKey(input),
        // A Person write holds its advisory-lock transaction by design.
        addItem: (...args) =>
          args[0].type === 'person'
            ? brain.addItem(...args)
            : recorded('write', () => brain.addItem(...args)),
        linkItems: (...args) =>
          recorded('link', () => brain.linkItems(...args)),
      }
      await save({ writer })
      expect(calls).toEqual(new Set(['read', 'write', 'link']))

      calls.clear()
      // A narrowing Calendar write reconciles notes between its guarded
      // transactions.
      await write(ada.id, decline(ada.id), writer)
      expect([...calls]).toEqual(expect.arrayContaining(['read', 'write']))
    })

    it('does not emit ready again for an already linked file on an unchanged sync', async () => {
      const { ada, write, save, workspaceId } = await setup(testDb.db)
      await write(ada.id)
      await save()
      expect(await readyEventsFor(workspaceId)).toHaveLength(1)
      await testDb.db
        .delete(workspaceEvent)
        .where(eq(workspaceEvent.workspaceId, workspaceId))
      await testDb.db.execute(sql`
        delete from public.workspace_event_occurrence
        where workspace_id = ${workspaceId}
      `)

      await write(ada.id)

      expect(await readyEventsFor(workspaceId)).toEqual([])
    })

    it('does not emit ready during a sync while the saved checkpoint is missing', async () => {
      const { ada, write, save, workspaceId, key, fileId } = await setup(
        testDb.db,
      )
      await write(ada.id)
      await save()
      await testDb.db
        .update(meetingNotes)
        .set({ modifiedTime: null })
        .where(eq(meetingNotes.workspaceId, workspaceId))
      await testDb.db
        .delete(meetingApproval)
        .where(eq(meetingApproval.workspaceId, workspaceId))
      await testDb.db
        .delete(workspaceEvent)
        .where(eq(workspaceEvent.workspaceId, workspaceId))
      await testDb.db.execute(sql`
        delete from public.workspace_event_occurrence
        where workspace_id = ${workspaceId}
      `)

      await write(ada.id)
      expect(await readyEventsFor(workspaceId)).toEqual([])

      await save({
        text: 'Retry after the checkpoint rollback',
        modifiedTime: editedModifiedTime,
      })
      const ready = await readyEventsFor(workspaceId)
      expect(ready).toHaveLength(1)
      expect(ready[0]?.payload).toMatchObject({
        meeting_key: key,
        file_id: fileId,
      })
    })

    it('emits ready only for linked meetings when a reserved meeting is missing from Brain', async () => {
      const {
        brain,
        ada,
        key,
        event,
        write,
        save,
        workspaceId,
        rows,
        meeting,
      } = await setup(testDb.db)
      await write(ada.id)
      const secondUid = randomUUID()
      const secondKey = `gcal:${secondUid}`
      const secondEvent = event(ada.id, { iCalUID: secondUid })
      const failing: BrainShape = {
        ...brain,
        addItem: (item, options) =>
          item.type === 'meeting'
            ? Effect.fail(
                new HelixError({
                  message: 'Injected Meeting write failure',
                  status: 503,
                }),
              )
            : brain.addItem(item, options),
      }
      await expect(write(ada.id, secondEvent, failing)).rejects.toThrow()
      expect(
        (await rows()).some(
          (row: { meetingKey: string }) => row.meetingKey === secondKey,
        ),
      ).toBe(true)

      await save({
        text: 'First meeting notes',
        modifiedTime: editedModifiedTime,
      })
      const first = await meeting()
      const afterSave = await readyEventsFor(workspaceId)
      expect(afterSave).toHaveLength(1)
      expect(afterSave[0]?.payload).toMatchObject({
        meeting_key: key,
        meeting_item_id: first?.id,
      })

      await write(ada.id, secondEvent)
      const second = await meeting(secondKey)
      const events = await readyEventsFor(workspaceId)
      expect(events).toHaveLength(2)
      expect(events[1]?.payload).toMatchObject({
        meeting_key: secondKey,
        meeting_item_id: second?.id,
      })
      expect(JSON.stringify(events)).not.toContain('"meeting_item_id":null')
    })

    it('emits a link repair after a conflict that follows link creation', async () => {
      const {
        brain,
        workspaceId,
        ada,
        event,
        key,
        fileId,
        write,
        save,
        meeting,
        document,
        noteLinks,
      } = await setup(testDb.db)
      await write(ada.id)
      await save()
      const first = await meeting()
      const saved = await document()
      if (!first || !saved) throw new Error('Missing notes endpoints')
      await Effect.runPromise(
        brain.unlinkItems({
          tenantId: workspaceId,
          from: first.id,
          to: saved.id,
          edge: 'HAS_NOTES',
        }),
      )
      await expect(noteLinks()).resolves.toEqual([])
      let mutated = false
      const writer: BrainShape = {
        ...brain,
        linkItems: (...args) =>
          Effect.gen(function* () {
            const result = yield* brain.linkItems(...args)
            if (!mutated && args[0].edge === 'HAS_NOTES') {
              mutated = true
              const current = yield* readNotesDocument(
                brain,
                workspaceId,
                fileId,
              )
              if (current)
                yield* brain.addItem(
                  { ...current },
                  { ifRevision: current.revision ?? '' },
                )
            }
            return result
          }),
      }
      const before = (await readyEventsFor(workspaceId)).length

      await write(ada.id, event(ada.id), writer)

      expect(mutated).toBe(true)
      const ready = await readyEventsFor(workspaceId)
      expect(ready).toHaveLength(before + 1)
      expect(ready.at(-1)?.payload).toMatchObject({
        meeting_key: key,
        file_id: fileId,
        meeting_item_id: first.id,
      })
    })

    it('records each shared meeting’s own lead on ready events after a save', async () => {
      const { ada, tunde, event, write, save, workspaceId, key, row } =
        await setup(testDb.db)
      await write(ada.id)
      await save()
      const secondUid = randomUUID()
      const secondKey = `gcal:${secondUid}`
      const secondEvent = event(tunde.id, {
        iCalUID: secondUid,
        organizer: { email: tunde.email, self: true },
        attendees: [ada, tunde].map(({ id, email }) => ({
          email,
          self: id === tunde.id,
          responseStatus: 'accepted',
        })),
      })
      await write(tunde.id, secondEvent)
      expect((await row(secondKey)).leadUserId).toBe(tunde.id)
      const before = (await readyEventsFor(workspaceId)).length

      await save({
        meetingKey: key,
        memberId: ada.id,
        text: 'Both leads share this file',
        modifiedTime: editedModifiedTime,
      })

      const ready = (await readyEventsFor(workspaceId)).slice(before)
      expect(ready).toHaveLength(2)
      expect(ready.map((event) => event.payload)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            meeting_key: key,
            lead_user_id: ada.id,
          }),
          expect.objectContaining({
            meeting_key: secondKey,
            lead_user_id: tunde.id,
          }),
        ]),
      )
    })

    it('does not emit a deletion event when deleting an unsaved placeholder', async () => {
      const { brain, workspaceId, ada, tunde, write, save, document, decline } =
        await setup(testDb.db)
      await write(ada.id)
      let interleaved = false
      const writer: BrainShape = {
        ...brain,
        addItem: (...args) =>
          Effect.gen(function* () {
            if (
              !interleaved &&
              args[0].type === 'document' &&
              args[0].body === ''
            ) {
              interleaved = true
              const placeholder = yield* brain.addItem(...args)
              yield* Effect.promise(() => write(tunde.id, decline(tunde.id)))
              return placeholder
            }
            return yield* brain.addItem(...args)
          }),
      }

      await save({
        memberId: tunde.id,
        text: 'Fetched private text',
        modifiedTime: editedModifiedTime,
        writer,
      })

      expect(interleaved).toBe(true)
      await expect(document()).resolves.toBeNull()
      const deleted = (await eventsFor(workspaceId)).filter(
        (event) => event.type === 'meeting.notes.deleted.v1',
      )
      expect(deleted).toEqual([])
    })

    describe('extraction source', () => {
      const example = meetingExamples[0]

      async function prepare() {
        const context = await setup(testDb.db)
        const { db, brain, workspaceId, key, fileId, ada, tunde } = context
        await context.write(ada.id)
        await context.save({ text: example.notes })
        // The synced Person labels still have their old names.
        await db
          .update(user)
          .set({ name: 'Rapture' })
          .where(eq(user.id, ada.id))
        await db
          .update(user)
          .set({ name: 'Julian Okeke' })
          .where(eq(user.id, tunde.id))
        const input = {
          db,
          brain,
          readerUserId: ada.id,
          source: {
            workspaceId,
            meetingKey: key,
            documentKey: `gdrive:${fileId}`,
            modifiedTime: firstModifiedTime,
          },
          extraction: meetingExtractionSchema.parse(example.expected),
        }
        const resolve = async (overrides: Partial<typeof input> = {}) =>
          (await resolveMeetingExtraction({ ...input, ...overrides })).unwrap()
        return { context, input, resolve }
      }

      const unavailable = { kind: 'ineligible', reason: 'unavailable' }

      it('preserves every field, separates owners and rechecks actual Document access', async () => {
        const { context, input, resolve } = await prepare()
        const { ada, tunde, brain, read } = context
        const { decisions, actionItems } = example.expected
        const owner = (userId: string) => ({
          kind: 'resolved',
          userId,
          personKey: `user:${userId}`,
        })
        const validated = {
          kind: 'validated',
          source: input.source,
          decisions: [
            { ...decisions[0], owner: owner(ada.id), sourceAccess: 'allowed' },
          ],
          actionItems: [
            {
              ...actionItems[0],
              owner: owner(tunde.id),
              sourceAccess: 'allowed',
            },
          ],
        }
        expect(await resolve()).toEqual(validated)
        const asJulian = { readerUserId: tunde.id }
        expect(await resolve(asJulian)).toEqual(validated)
        const meeting = await context.meeting()
        const doc = await context.document()
        if (!doc || !meeting) throw new Error('Missing linked notes')
        await Effect.runPromise(
          brain.addItem(
            { ...doc, scope: membersScope([ada.id]) },
            { ifRevision: doc.revision ?? '' },
          ),
        )
        expect(await read(meeting.id, tunde.id)).not.toBeNull()
        expect(await read(doc.id, tunde.id)).toBeNull()
        expect(await resolve(asJulian)).toEqual(unavailable)
        expect(await resolve()).toEqual({
          ...validated,
          actionItems: [
            {
              ...actionItems[0],
              owner: owner(tunde.id),
              sourceAccess: 'denied',
            },
          ],
        })
      })

      it('never breaks a tie by attendance or access and excludes former and foreign members', async () => {
        const { context, input, resolve } = await prepare()
        const { db, third, tunde } = context
        const other = await setup(db)
        await db
          .update(user)
          .set({ name: 'Julian' })
          .where(eq(user.id, other.ada.id))
        await db
          .update(user)
          .set({ name: 'Julian Lee' })
          .where(eq(user.id, third.id))
        expect(await resolve()).toMatchObject({
          actionItems: [
            { owner: { kind: 'ambiguous' }, sourceAccess: 'not_applicable' },
          ],
        })
        await db.delete(member).where(eq(member.userId, third.id))
        expect(await resolve()).toMatchObject({
          actionItems: [{ owner: { kind: 'resolved', userId: tunde.id } }],
        })
        await db.delete(member).where(eq(member.userId, tunde.id))
        expect(await resolve()).toMatchObject({
          actionItems: [
            { owner: { kind: 'unmatched' }, sourceAccess: 'not_applicable' },
          ],
        })
        expect(await resolve({ readerUserId: tunde.id })).toEqual(unavailable)
        expect(
          await resolve({
            readerUserId: other.ada.id,
            source: { ...input.source, workspaceId: other.workspaceId },
          }),
        ).toEqual(unavailable)
      })

      it('honors an in-flight audience restriction before Brain scopes change', async () => {
        const { context, resolve } = await prepare()
        const { db, ada, tunde, workspaceId } = context
        await db
          .update(calendarMeeting)
          .set({ pendingUserIds: [ada.id] })
          .where(eq(calendarMeeting.workspaceId, workspaceId))
        expect(await resolve()).toMatchObject({
          actionItems: [
            {
              owner: { kind: 'resolved', userId: tunde.id },
              sourceAccess: 'denied',
            },
          ],
        })
        expect(await resolve({ readerUserId: tunde.id })).toEqual(unavailable)
      })

      it('keeps a pending restriction when the save finishes during the graph read', async () => {
        const { context, resolve } = await prepare()
        const { db, brain, ada, workspaceId, write, event } = context
        await db
          .update(calendarMeeting)
          .set({ pendingUserIds: [ada.id] })
          .where(eq(calendarMeeting.workspaceId, workspaceId))

        const result = await resolve({
          brain: {
            ...brain,
            neighborhood: (args) =>
              brain.neighborhood(args).pipe(
                Effect.tap(() =>
                  Effect.promise(() =>
                    write(
                      ada.id,
                      event(ada.id, {
                        attendees: [{ email: ada.email, self: true }],
                      }),
                    ),
                  ),
                ),
              ),
          },
        })
        expect(result).toMatchObject({
          kind: 'validated',
          actionItems: [{ sourceAccess: 'denied' }],
        })
      })

      it('holds shared findings for both Meetings and never widens the private audience', async () => {
        const { context, input, resolve } = await prepare()
        const { ada, tunde, third, event, write } = context
        const uid = randomUUID()
        const second = event(ada.id, {
          iCalUID: uid,
          attendees: [ada, third].map(({ id, email }) => ({
            email,
            self: id === ada.id,
          })),
        })
        await write(ada.id, second)
        for (const meetingKey of [context.key, `gcal:${uid}`]) {
          expect(
            await resolve({ source: { ...input.source, meetingKey } }),
          ).toEqual({ kind: 'ineligible', reason: 'ambiguous_meeting' })
        }
        expect(await resolve({ readerUserId: tunde.id })).toEqual(unavailable)
        await write(ada.id, { ...second, attachments: [] })
        expect(await resolve()).toMatchObject({ kind: 'validated' })
        expect(
          await resolve({
            source: { ...input.source, meetingKey: `gcal:${uid}` },
          }),
        ).toEqual(unavailable)
      })

      it('keeps repeated owners and empty extractions without extra Brain reads per finding', async () => {
        const { context, input, resolve } = await prepare()
        const { brain, tunde } = context
        let reads = 0
        const counted: BrainShape = {
          ...brain,
          readNoteByCanonicalKey: (args) => {
            reads++
            return brain.readNoteByCanonicalKey(args)
          },
          neighborhood: (args) => {
            reads++
            return brain.neighborhood(args)
          },
        }
        const second = {
          ...example.expected.actionItems[0],
          deliverable: 'File the policy',
          evidence: 'Julian will file it.',
          recipients: [],
          deadline: null,
        }
        await context.save({
          text: example.notes + ' ' + second.evidence,
          modifiedTime: editedModifiedTime,
        })
        const source = { ...input.source, modifiedTime: editedModifiedTime }
        const actionItems = [...input.extraction.actionItems, second]
        const finding = {
          owner: { kind: 'resolved', userId: tunde.id },
          sourceAccess: 'allowed',
        }
        expect(
          await resolve({
            brain: counted,
            source,
            extraction: { decisions: [], actionItems },
          }),
        ).toMatchObject({
          actionItems: [finding, { ...second, ...finding }],
        })
        expect(reads).toBe(2)
        expect(
          await resolve({
            source,
            extraction: { decisions: [], actionItems: [] },
          }),
        ).toEqual({
          kind: 'validated',
          source,
          decisions: [],
          actionItems: [],
        })
      })

      it('requires the specific recurring occurrence even after it moves', async () => {
        const { context, input, resolve } = await prepare()
        const { ada, event, write, uid, save } = context
        await write(ada.id, event(ada.id, { attachments: [] }))
        const occurrence = event(ada.id, {
          id: randomUUID(),
          recurringEventId: uid,
          originalStartTime: { dateTime: '2026-11-30T09:00:00-05:00' },
        })
        const meetingKey = `gcal:${uid}:2026-11-30T14:00:00.000Z`
        await write(ada.id, occurrence)
        await save({ text: example.notes, meetingKey })
        expect(await resolve()).toEqual(unavailable)
        const source = { ...input.source, meetingKey }
        expect(await resolve({ source })).toMatchObject({
          kind: 'validated',
          source,
        })
      })

      it('rejects cancellation even with an intact link and readable notes', async () => {
        const { context, resolve } = await prepare()
        await context.write(context.ada.id, {
          id: context.event(context.ada.id).id,
          status: 'cancelled',
        })
        expect(await resolve()).toEqual({
          kind: 'ineligible',
          reason: 'cancelled',
        })
      })

      it('requires both a live ledger row and its edge', async () => {
        const { context, resolve } = await prepare()
        const { db, workspaceId, brain } = context
        const row = eq(meetingNotes.workspaceId, workspaceId)
        await db.update(meetingNotes).set({ detaching: true }).where(row)
        expect(await resolve()).toEqual(unavailable)
        await db.update(meetingNotes).set({ detaching: false }).where(row)
        const meeting = await context.meeting()
        const doc = await context.document()
        if (!meeting || !doc) throw new Error('Missing linked notes')
        const link = {
          tenantId: workspaceId,
          from: meeting.id,
          to: doc.id,
          edge: 'HAS_NOTES',
        }
        await Effect.runPromise(brain.unlinkItems(link))
        expect(await resolve()).toEqual(unavailable)
        await Effect.runPromise(
          brain.linkItems({ ...link, actor: doc.origin.actor }),
        )
        await db.delete(meetingNotes).where(row)
        expect(await resolve()).toEqual(unavailable)
      })

      it('never substitutes an approved snapshot for private live notes', async () => {
        const { context, input, resolve } = await prepare()
        const { brain, workspaceId, third } = context
        const meeting = await context.meeting()
        const doc = await context.document()
        if (!meeting || !doc) throw new Error('Missing linked notes')
        await Effect.runPromise(
          brain.addItem(
            { ...meeting, scope: orgScope() },
            { ifRevision: meeting.revision ?? '' },
          ),
        )
        const documentKey = input.source.documentKey + '#approved'
        const snapshot = await Effect.runPromise(
          brain.addItem(
            {
              ...doc,
              canonical: { type: 'gdrive_approved', value: documentKey },
              scope: orgScope(),
            },
            { ifRevision: null },
          ),
        )
        await Effect.runPromise(
          brain.linkItems({
            tenantId: workspaceId,
            from: meeting.id,
            to: snapshot.id,
            edge: 'HAS_NOTES',
            actor: doc.origin.actor,
          }),
        )
        expect(await context.read(snapshot.id, third.id)).not.toBeNull()
        expect(await resolve({ readerUserId: third.id })).toEqual(unavailable)
        expect(
          await resolve({ source: { ...input.source, documentKey } }),
        ).toEqual(unavailable)
        expect(await resolve()).toMatchObject({ kind: 'validated' })
      })

      it.each(['meeting', 'document'] as const)(
        'rejects a deleted %s with a retained ledger row',
        async (type) => {
          const { context, resolve } = await prepare()
          const { brain, workspaceId, key, fileId } = context
          await Effect.runPromise(
            brain.deleteItemByKey({
              tenantId: workspaceId,
              canonicalValue: type === 'meeting' ? key : `gdrive:${fileId}`,
            }),
          )
          expect(await resolve()).toEqual(unavailable)
        },
      )

      it('rejects an empty placeholder, then checks fresh IDs after recreation', async () => {
        const { context, resolve } = await prepare()
        const { brain, workspaceId, save } = context
        const doc = await context.document()
        if (!doc) throw new Error('Missing notes')
        await Effect.runPromise(
          brain.addItem(
            { ...doc, label: 'Meeting notes', body: '' },
            { ifRevision: doc.revision ?? '' },
          ),
        )
        expect(await resolve()).toEqual({
          kind: 'ineligible',
          reason: 'empty_notes',
        })
        await Effect.runPromise(
          brain.deleteItemByKey({
            tenantId: workspaceId,
            canonicalValue: `gdrive:${context.fileId}`,
          }),
        )
        await save({ text: example.notes })
        expect((await context.document())?.id).not.toBe(doc.id)
        expect(await resolve()).toMatchObject({ kind: 'validated' })
      })

      it('rejects old checkpoints and changed passages independently', async () => {
        const { context, input, resolve } = await prepare()
        const { db, workspaceId } = context
        const stale = { kind: 'ineligible', reason: 'stale_source' }
        await context.save({
          text: example.notes.replace('18 December', '19 December'),
          modifiedTime: editedModifiedTime,
        })
        expect(await resolve()).toEqual(stale)
        const source = { ...input.source, modifiedTime: editedModifiedTime }
        expect(await resolve({ source })).toEqual({
          kind: 'ineligible',
          reason: 'invalid_extraction',
        })
        await db
          .update(meetingNotes)
          .set({ modifiedTime: firstModifiedTime })
          .where(eq(meetingNotes.workspaceId, workspaceId))
        expect(await resolve({ source })).toEqual(stale)
        expect(await resolve()).toEqual(stale)
      })

      it('returns sanitized operational errors separately from ineligible sources', async () => {
        const { input } = await prepare()
        const log = vi
          .spyOn(console, 'error')
          .mockImplementation(() => undefined)
        onTestFinished(() => log.mockRestore())
        const failed = await resolveMeetingExtraction({
          ...input,
          brain: {
            ...input.brain,
            neighborhood: () =>
              Effect.fail(
                new HelixError({
                  message: example.notes,
                  status: 503,
                  cause: Object.assign(new Error('guest@example.test'), {
                    code: 'ECONNRESET',
                  }),
                }),
              ),
          },
        })
        expect(failed).toMatchObject({
          status: 'error',
          error: { _tag: 'MeetingResolutionError', service: 'brain' },
        })
        const invalidId = WorkspaceId.make('invalid-uuid')
        const rejected = await resolveMeetingExtraction({
          ...input,
          source: { ...input.source, workspaceId: invalidId },
        })
        expect(rejected).toMatchObject({
          status: 'error',
          error: { _tag: 'MeetingResolutionError', service: 'database' },
        })
        expect(log.mock.calls).toEqual([
          [
            expect.objectContaining({
              service: 'garden-staging',
              event: 'meeting_resolution.read_failed',
              dependency: 'brain',
              errors: ['HelixError: 503', 'Error: ECONNRESET'],
            }),
          ],
          [
            expect.objectContaining({
              service: 'garden-staging',
              event: 'meeting_resolution.read_failed',
              dependency: 'database',
              errors: ['Error', 'error: 22P02'],
            }),
          ],
        ])
        const output = JSON.stringify([failed, rejected, log.mock.calls])
        for (const text of [
          JSON.stringify(example.notes).slice(1, -1),
          'guest@example.test',
          invalidId,
        ])
          expect(output).not.toContain(text)
      })
    })

    it('emits a saved document deletion after a failed reset transaction', async () => {
      const {
        ada,
        third,
        tunde,
        event,
        write,
        save,
        document,
        workspaceId,
        fileId,
      } = await setup(testDb.db)
      await write(ada.id)
      await save()
      const saved = await document()
      if (!saved) throw new Error('Missing saved document')
      const secondEvent = event(third.id, {
        iCalUID: randomUUID(),
        organizer: { email: third.email, self: true },
        attendees: [{ email: tunde.email, responseStatus: 'declined' }],
      })
      const originalNotify = changes.notifyNotesChange
      let failed = false
      const notify = vi.spyOn(changes, 'notifyNotesChange')
      notify.mockImplementation(async (tx, change) => {
        if (!failed && change.change === 'deleted') {
          failed = true
          throw new Error('Injected reset failure')
        }
        await originalNotify(tx, change)
      })
      onTestFinished(() => notify.mockRestore())

      await expect(write(third.id, secondEvent)).rejects.toThrow()

      expect(failed).toBe(true)
      await expect(document()).resolves.toBeNull()
      const deletedEvents = async () =>
        (await eventsFor(workspaceId)).filter(
          (event) => event.type === 'meeting.notes.deleted.v1',
        )
      expect(await deletedEvents()).toEqual([])
      const markers = async () => {
        const result = await testDb.db.execute<{
          pending: number
          completed: number
        }>(sql`
          select
            count(*) filter (where value = 1)::int as pending,
            count(*) filter (where value = 2)::int as completed
          from public.workspace_event_occurrence
          where workspace_id = ${workspaceId}
            and key like ${`delete-pending:${fileId}:%`}
        `)
        return result.rows[0] ?? { pending: 0, completed: 0 }
      }
      expect(await markers()).toEqual({ pending: 1, completed: 0 })

      await write(third.id, secondEvent)

      expect(await deletedEvents()).toHaveLength(1)
      expect(await markers()).toEqual({ pending: 0, completed: 1 })

      await testDb.db.execute(sql`
        insert into public.workspace_event_occurrence (workspace_id, key, value)
        values (
          ${workspaceId},
          ${`delete-pending:${fileId}:${saved.id}`},
          1
        )
        on conflict (workspace_id, key) do nothing
      `)
      expect(await markers()).toEqual({ pending: 0, completed: 1 })

      await write(third.id, secondEvent)

      expect(await deletedEvents()).toHaveLength(1)
    })

    it('emits one pending repair when two unchanged reconciliations capture it', async () => {
      const {
        brain,
        ada,
        event,
        write,
        save,
        meeting,
        document,
        workspaceId,
        key,
        fileId,
      } = await setup(testDb.db)
      await write(ada.id)
      await save()
      const first = await meeting()
      const saved = await document()
      if (!first || !saved) throw new Error('Missing notes endpoints')
      await Effect.runPromise(
        brain.unlinkItems({
          tenantId: workspaceId,
          from: first.id,
          to: saved.id,
          edge: 'HAS_NOTES',
        }),
      )
      await testDb.db.execute(sql`
        insert into public.workspace_event_occurrence (workspace_id, key, value)
        values (
          ${workspaceId},
          ${`repair-pending:${key}:${fileId}`},
          1
        )
        on conflict (workspace_id, key) do nothing
      `)
      let linked = 0
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const writer: BrainShape = {
        ...brain,
        linkItems: (...args) =>
          Effect.gen(function* () {
            if (args[0].edge === 'HAS_NOTES') {
              linked += 1
              if (linked === 2) release()
              yield* Effect.promise(() => gate)
            }
            return yield* brain.linkItems(...args)
          }),
      }
      const before = (await readyEventsFor(workspaceId)).length

      await Promise.all([
        write(ada.id, event(ada.id), writer),
        write(ada.id, event(ada.id), writer),
      ])

      expect(linked).toBeGreaterThanOrEqual(2)
      expect(await readyEventsFor(workspaceId)).toHaveLength(before + 1)
      const pending = await testDb.db.execute<{ count: number }>(sql`
        select count(*)::int as count
        from public.workspace_event_occurrence
        where workspace_id = ${workspaceId}
          and key = ${`repair-pending:${key}:${fileId}`}
      `)
      expect(pending.rows[0]?.count ?? 0).toBe(0)
    })
  },
)
