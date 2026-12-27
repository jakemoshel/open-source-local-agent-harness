import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { BookOpen, FolderOpen, Plus } from 'lucide-react'
import type { HarnessConfig, Skill } from '@shared/types'
import { call, ea, useOp } from '@/lib/api'
import { shortPath } from '@/lib/format'
import { cx } from '@/lib/cx'
import { scrollVirtualRowIntoView, useVirtualWindow } from '@/lib/virtual-list'
import { Button, Card, Empty, Input, Modal, PageHeader, Textarea } from '@/components/ui'
import { useAction } from '@/components/toast'

export const SKILL_ROW_HEIGHT = 88
const SKILL_PAD_TOP = 6

export interface SkillUsage {
  name: string
  suggested: number
  loaded: number
  succeeded: number
  failed: number
}

const TEMPLATE = (name: string) => `---
name: ${name}
description: One line on when to use this skill.
---

# ${name}

1. Step one
2. Step two
`

const SkillSidebarRow = memo(function SkillSidebarRow({
  skill,
  index,
  usage,
  isSelected,
  onSelect
}: {
  skill: Skill
  index: number
  usage: SkillUsage | undefined
  isSelected: boolean
  onSelect: (name: string) => void
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={isSelected}
      tabIndex={isSelected ? 0 : -1}
      data-skill-row=""
      data-skill-index={index}
      onClick={() => onSelect(skill.name)}
      className={cx(
        'flex h-[88px] w-full flex-col justify-between overflow-hidden rounded-md px-2.5 py-2 text-left',
        isSelected ? 'bg-bg-3' : 'hover:bg-hover'
      )}
    >
      <div>
        <div className="truncate text-[13px] font-medium">{skill.name}</div>
        <div className="line-clamp-2 text-xs text-fg-3">{skill.description}</div>
      </div>
      <div className="truncate text-xs text-fg-3">
        {skill.pinned ? 'Pinned · ' : ''}{usage?.loaded ?? 0} agent loads · {usage?.suggested ?? 0} suggestions
      </div>
    </button>
  )
})

/**
 * Virtualized Skills sidebar.
 * Note: browser Find-in-Page (Cmd/Ctrl+F) only searches currently mounted rows.
 */
export const SkillsSidebar = memo(function SkillsSidebar({
  skills,
  usageByName,
  selected,
  onSelect
}: {
  skills: Skill[]
  usageByName: ReadonlyMap<string, SkillUsage>
  selected: string | null
  onSelect: (name: string) => void
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const focusSelectedRef = useRef(false)
  const win = useVirtualWindow(listRef, skills.length, {
    rowHeight: SKILL_ROW_HEIGHT,
    overscan: 10,
    padTop: SKILL_PAD_TOP,
    selfScroll: true,
    defaultViewportHeight: 560
  })

  const selectedIndex = useMemo(
    () => (selected ? skills.findIndex((s) => s.name === selected) : -1),
    [skills, selected]
  )

  useEffect(() => {
    if (selectedIndex < 0) return
    scrollVirtualRowIntoView(listRef.current, selectedIndex, SKILL_ROW_HEIGHT, SKILL_PAD_TOP)
    if (focusSelectedRef.current) {
      const btn = listRef.current?.querySelector<HTMLButtonElement>(`[data-skill-index="${selectedIndex}"]`)
      if (btn) {
        btn.focus({ preventScroll: true })
        focusSelectedRef.current = false
      }
    }
  }, [selectedIndex, win.start, win.end])

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (!skills.length) return
      let next = -1
      if (e.key === 'ArrowDown') next = Math.min(skills.length - 1, selectedIndex < 0 ? 0 : selectedIndex + 1)
      else if (e.key === 'ArrowUp') next = Math.max(0, selectedIndex < 0 ? 0 : selectedIndex - 1)
      else if (e.key === 'Home') next = 0
      else if (e.key === 'End') next = skills.length - 1
      if (next < 0) return
      e.preventDefault()
      focusSelectedRef.current = true
      // Keep focus inside the listbox if a jump unmounts the previously focused row.
      listRef.current?.focus({ preventScroll: true })
      onSelect(skills[next].name)
      scrollVirtualRowIntoView(listRef.current, next, SKILL_ROW_HEIGHT, SKILL_PAD_TOP)
    },
    [skills, selectedIndex, onSelect]
  )

  const visible = skills.slice(win.start, win.end)

  return (
    <Card className="overflow-hidden">
      <div
        ref={listRef}
        role="listbox"
        aria-label="Skills"
        tabIndex={0}
        onKeyDown={onKeyDown}
        className="max-h-[70vh] overflow-y-auto p-1.5 outline-none"
      >
        {win.topPad > 0 && <div aria-hidden="true" className="select-none" style={{ height: win.topPad }} />}
        {visible.map((s, idx) => (
          <SkillSidebarRow
            key={s.dir}
            skill={s}
            index={win.start + idx}
            usage={usageByName.get(s.name)}
            isSelected={s.name === selected}
            onSelect={onSelect}
          />
        ))}
        {win.bottomPad > 0 && <div aria-hidden="true" className="select-none" style={{ height: win.bottomPad }} />}
      </div>
    </Card>
  )
})

const SkillEditor = memo(function SkillEditor({
  selected,
  current,
  usage,
  onSaved
}: {
  selected: string | null
  current: Skill | undefined
  usage: SkillUsage | undefined
  onSaved: () => void
}) {
  const [content, setContent] = useState('')
  const [original, setOriginal] = useState('')
  const act = useAction()

  useEffect(() => {
    if (!selected) return
    // Clicking through skills quickly: only the one now selected may fill the editor.
    let active = true
    void call<{ content: string }>('skills_get', { name: selected })
      .then((r) => {
        if (!active) return
        setContent(r.content)
        setOriginal(r.content)
      })
      .catch(() => undefined)
    return () => { active = false }
  }, [selected])

  return (
    <Card>
      {current && (
        <div className="border-b border-line px-4 py-2 text-xs text-fg-3">
          Tasks that loaded this skill: {usage?.succeeded ?? 0} succeeded · {usage?.failed ?? 0} failed
        </div>
      )}
      <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
        <span className="truncate font-mono text-xs text-fg-3">{current && shortPath(current.path)}</span>
        <div className="flex gap-2">
          <Button size="sm" disabled={content === original} onClick={() => setContent(original)}>
            Discard
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={content === original}
            onClick={() =>
              act(async () => {
                await call('skills_save', { name: selected, content })
                setOriginal(content)
                onSaved()
              }, 'Skill saved')
            }
          >
            Save
          </Button>
        </div>
      </div>
      <Textarea mono value={content} onChange={(e) => setContent(e.target.value)} className="min-h-[60vh] resize-none rounded-none border-0 p-4 focus:border-0" />
    </Card>
  )
})

const NewSkillModal = memo(function NewSkillModal({
  open,
  onClose,
  onCreated
}: {
  open: boolean
  onClose: () => void
  onCreated: (name: string) => Promise<void>
}) {
  const [newName, setNewName] = useState('')
  const act = useAction()

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New skill"
      footer={
        <Button
          variant="primary"
          disabled={!newName}
          onClick={() =>
            act(async () => {
              const name = newName
              await call('skills_save', { name, content: TEMPLATE(name) })
              onClose()
              setNewName('')
              await onCreated(name)
            }, 'Created')
          }
        >
          Create
        </Button>
      }
    >
      <Input mono autoFocus value={newName} onChange={(e) => setNewName(e.target.value.replace(/\s+/g, '-').toLowerCase())} placeholder="skill-name" />
    </Modal>
  )
})

export function Skills() {
  const { data: skills, reload } = useOp<Skill[]>('skills_list', {}, { refreshOn: ['audit:new'] })
  const { data: config } = useOp<HarnessConfig>('config_get', {}, {})
  const { data: usage } = useOp<SkillUsage[]>('skills_stats', {}, { refreshOn: ['run:update', 'audit:new'] })
  const [selected, setSelected] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  useEffect(() => {
    if (!selected && skills?.length) setSelected(skills[0].name)
  }, [skills, selected])

  const usageByName = useMemo(() => {
    const map = new Map<string, SkillUsage>()
    if (usage) {
      for (const u of usage) map.set(u.name, u)
    }
    return map
  }, [usage])

  const current = useMemo(() => skills?.find((s) => s.name === selected), [skills, selected])

  const handleSaved = useCallback(() => {
    void reload()
  }, [reload])

  const handleCloseModal = useCallback(() => setCreating(false), [])

  const handleCreated = useCallback(
    async (name: string) => {
      await reload()
      setSelected(name)
    },
    [reload]
  )

  return (
    <>
      <PageHeader
        title="Skills"
        description="Short core procedures, with detailed recipes in references/. Agents read only needed pages; search includes aliases and reference text. Add pinned: true to protect a skill."
        actions={
          <>
            {config && (
              <Button icon={<FolderOpen className="size-3.5" />} onClick={() => ea.open(config.skillsDir)}>
                Open folder
              </Button>
            )}
            <Button variant="primary" icon={<Plus className="size-3.5" />} onClick={() => setCreating(true)}>
              New skill
            </Button>
          </>
        }
      />
      {skills?.length ? (
        <div className="grid grid-cols-[260px_minmax(0,1fr)] gap-6">
          <SkillsSidebar skills={skills} usageByName={usageByName} selected={selected} onSelect={setSelected} />
          <SkillEditor selected={selected} current={current} usage={current ? usageByName.get(current.name) : undefined} onSaved={handleSaved} />
        </div>
      ) : (
        <Card>
          <Empty icon={<BookOpen className="size-4" />} title="No skills yet" description="Jarvis writes these as it learns." />
        </Card>
      )}
      <NewSkillModal open={creating} onClose={handleCloseModal} onCreated={handleCreated} />
    </>
  )
}
