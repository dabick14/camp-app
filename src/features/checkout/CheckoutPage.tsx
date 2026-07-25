import { useMemo, useState } from 'react'
import { useParams } from 'react-router-dom'
import { getAuth } from 'firebase/auth'
import { toast } from 'sonner'
import { CheckSquare, Search, Square, X } from 'lucide-react'
import { PageTitle } from '@/components/ui/page-title'
import { PageContainer } from '@/components/ui/page-container'
import { PageError, PageLoading, EmptyState } from '@/components/ui/states'
import { Input } from '@/components/ui/input'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { useCampData } from '@/features/camp-layout/CampDataContext'
import { markTagReturned, unmarkTagReturned } from '@/features/participants/services/participantService'
import type { Participant } from '@/features/participants/types'

function getUpdatedBy(): string {
  const user = getAuth().currentUser
  return user?.email ?? user?.uid ?? 'admin'
}

type TagFilter = 'OUTSTANDING' | 'RETURNED' | 'ALL'

const FILTERS: { value: TagFilter; label: string }[] = [
  { value: 'OUTSTANDING', label: 'Outstanding' },
  { value: 'RETURNED', label: 'Returned' },
  { value: 'ALL', label: 'All' },
]

export function CheckoutPage() {
  const { id: campId } = useParams<{ id: string }>()
  const {
    participants, subGroups, loading, error, participantsLoading, participantsError,
    refresh, patchParticipant,
  } = useCampData()

  const [filter, setFilter] = useState<TagFilter>('OUTSTANDING')
  const [subGroupFilter, setSubGroupFilter] = useState('ALL')
  const [searchRaw, setSearchRaw] = useState('')
  const [busy, setBusy] = useState<Set<string>>(new Set())

  const dataError = error || participantsError
  const stillLoading = loading || (participantsLoading && participants.length === 0)

  // Only checked-in participants ever had a tag issued — someone who never
  // arrived shouldn't show up as "outstanding" here.
  const arrived = useMemo(
    () => participants.filter((p) => p.registrationState === 'REGISTERED' && p.checkInState === 'ARRIVED'),
    [participants],
  )

  const totalOutstanding = useMemo(() => arrived.filter((p) => !p.tagReturned).length, [arrived])
  const totalReturned = arrived.length - totalOutstanding

  const searched = useMemo(() => {
    if (!searchRaw.trim()) return arrived
    const q = searchRaw.trim().toLowerCase()
    const qDigits = q.replace(/\D/g, '')
    return arrived.filter((p) =>
      p.fullName.toLowerCase().includes(q) ||
      (qDigits.length >= 3 && p.phone.replace(/\D/g, '').includes(qDigits)),
    )
  }, [arrived, searchRaw])

  const scoped = useMemo(
    () => (subGroupFilter === 'ALL' ? searched : searched.filter((p) => p.subGroupId === subGroupFilter)),
    [searched, subGroupFilter],
  )

  const filtered = useMemo(() => {
    if (filter === 'OUTSTANDING') return scoped.filter((p) => !p.tagReturned)
    if (filter === 'RETURNED') return scoped.filter((p) => !!p.tagReturned)
    return scoped
  }, [scoped, filter])

  // Grouped by sub-group — hand a coordinator their own chase list. Outstanding
  // counts in each header are computed from the current search/sub-group scope
  // but stay independent of the Outstanding/Returned/All toggle, so the count
  // is always the real chase number even while looking at the Returned tab.
  const groups = useMemo(() => {
    const outstandingBySubGroup = new Map<string, number>()
    for (const p of scoped) {
      if (p.tagReturned) continue
      outstandingBySubGroup.set(p.subGroupId, (outstandingBySubGroup.get(p.subGroupId) ?? 0) + 1)
    }

    const rowsBySubGroup = new Map<string, { name: string; rows: Participant[] }>()
    for (const p of filtered) {
      let g = rowsBySubGroup.get(p.subGroupId)
      if (!g) {
        g = { name: p.subGroupName, rows: [] }
        rowsBySubGroup.set(p.subGroupId, g)
      }
      g.rows.push(p)
    }

    return [...rowsBySubGroup.entries()]
      .map(([id, g]) => ({
        id,
        name: g.name,
        outstanding: outstandingBySubGroup.get(id) ?? 0,
        rows: g.rows.sort((a, b) => a.fullName.localeCompare(b.fullName)),
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [filtered, scoped])

  async function handleToggle(p: Participant, next: boolean) {
    if (!campId || busy.has(p.id)) return
    const prevReturned = p.tagReturned
    const uid = getUpdatedBy()
    patchParticipant(p.id, next
      ? { tagReturned: true, tagReturnedBy: uid }
      : { tagReturned: false, tagReturnedBy: undefined, tagReturnedAt: undefined },
    )
    setBusy((s) => new Set(s).add(p.id))
    try {
      if (next) await markTagReturned(campId, p.id, uid)
      else await unmarkTagReturned(campId, p.id, uid)
    } catch (err) {
      patchParticipant(p.id, { tagReturned: prevReturned })
      toast.error((err as Error)?.message ?? 'Failed to update tag status')
    } finally {
      setBusy((s) => {
        const updated = new Set(s)
        updated.delete(p.id)
        return updated
      })
    }
  }

  if (dataError) {
    return <PageContainer><PageError message={dataError} onRetry={refresh} /></PageContainer>
  }

  return (
    <PageContainer>
      <div className="mx-auto max-w-2xl">
        <PageTitle className="mb-1">Checkout</PageTitle>
        <p className="mb-4 text-sm text-muted-foreground">
          Tag returns for people already checked in. Unreturned tags incur fines — chase these before they leave.
        </p>

        {stillLoading ? (
          <PageLoading />
        ) : arrived.length === 0 ? (
          <EmptyState
            title="No one checked in yet."
            description="Tags are only tracked once a participant is checked in and roomed."
          />
        ) : (
          <>
            {/* ── Sticky count summary ─────────────────────────────────────────── */}
            <div className="sticky top-0 z-10 -mx-4 mb-4 border-b bg-background/95 px-4 py-2.5 backdrop-blur-sm sm:mx-0 sm:rounded-md sm:border sm:px-4">
              <div className="flex items-center justify-between gap-3 text-sm">
                <span>
                  <span className="text-lg font-semibold tabular-nums text-status-partial">{totalOutstanding}</span>
                  <span className="ml-1.5 text-muted-foreground">tag{totalOutstanding !== 1 ? 's' : ''} outstanding</span>
                </span>
                <span className="text-muted-foreground">
                  <span className="font-medium tabular-nums text-status-paid">{totalReturned}</span> returned
                </span>
              </div>
            </div>

            {/* ── Search ────────────────────────────────────────────────────────── */}
            <div className="relative mb-3">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={searchRaw}
                onChange={(e) => setSearchRaw(e.target.value)}
                placeholder="Name or phone…"
                className="h-11 pl-10 text-base"
              />
              {searchRaw && (
                <button
                  type="button"
                  onClick={() => setSearchRaw('')}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            {/* ── Filters ───────────────────────────────────────────────────────── */}
            <div className="mb-5 flex flex-wrap gap-2">
              <div className="flex overflow-hidden rounded-md border border-input text-sm">
                {FILTERS.map((f) => (
                  <button
                    key={f.value}
                    type="button"
                    onClick={() => setFilter(f.value)}
                    className={`min-h-11 px-3 transition-colors sm:min-h-8 ${
                      filter === f.value
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-background text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
              <Select value={subGroupFilter} onValueChange={setSubGroupFilter}>
                <SelectTrigger className="h-11 w-full flex-1 sm:h-8 sm:w-56">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ALL">All sub-groups</SelectItem>
                  {subGroups.map((sg) => (
                    <SelectItem key={sg.id} value={sg.id}>{sg.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* ── Grouped list ──────────────────────────────────────────────────── */}
            {groups.length === 0 ? (
              <EmptyState
                title={filter === 'OUTSTANDING' ? 'Nothing outstanding.' : 'No matches.'}
                description={filter === 'OUTSTANDING' ? 'Every checked-in tag in this scope has been returned.' : undefined}
              />
            ) : (
              <div className="space-y-6">
                {groups.map((g) => (
                  <div key={g.id}>
                    <div className="mb-2 flex items-center justify-between px-0.5">
                      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        {g.name}
                      </p>
                      <p className="text-xs font-medium text-status-partial">
                        {g.outstanding} outstanding
                      </p>
                    </div>
                    <div className="divide-y rounded-md border">
                      {g.rows.map((p) => {
                        const returned = !!p.tagReturned
                        const isBusy = busy.has(p.id)
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => handleToggle(p, !returned)}
                            disabled={isBusy}
                            className={`flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50 disabled:cursor-not-allowed disabled:opacity-60 ${
                              returned ? 'bg-status-paid-bg/60' : ''
                            }`}
                          >
                            {returned ? (
                              <CheckSquare className="h-5 w-5 shrink-0 text-status-paid" />
                            ) : (
                              <Square className="h-5 w-5 shrink-0 text-status-partial" />
                            )}
                            <span className="min-w-0 flex-1">
                              <span className="block truncate font-medium leading-snug">{p.fullName}</span>
                              <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                                {p.roomNumber ? `Room ${p.roomNumber}` : 'No room assigned'}
                              </span>
                            </span>
                            <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${
                              returned
                                ? 'bg-status-paid-bg text-status-paid'
                                : 'bg-status-partial-bg text-status-partial'
                            }`}>
                              {returned ? 'Returned' : 'Outstanding'}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </PageContainer>
  )
}
