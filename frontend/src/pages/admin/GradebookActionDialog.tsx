import { useEffect, useRef, useState } from 'react'

export type GradebookAction = {
  title: string
  description: string
  button: string
  maximum?: string
  reasonLimit?: number
  execute: (rawScore: string, reason: string) => Promise<boolean>
}

export function GradebookActionDialog({ action, close }: { action: GradebookAction; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [score, setScore] = useState('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])

  return <dialog ref={dialog} className="gradebook-action" aria-labelledby="gradebook-action-title" onCancel={(event) => {
    event.preventDefault()
    if (!saving) close()
  }}>
    <form onSubmit={async (event) => {
      event.preventDefault()
      if (action.reasonLimit && !reason.trim()) return
      setSaving(true)
      setFailed(false)
      if (await action.execute(score, reason.trim())) close()
      else {
        setSaving(false)
        setFailed(true)
      }
    }}>
      <h2 id="gradebook-action-title">{action.title}</h2>
      <p>{action.description}</p>
      {action.maximum ? <label className="admin-field"><span>Score</span><input autoFocus required type="number" min="0" max={action.maximum} step="0.01" value={score} onChange={(event) => setScore(event.target.value)} /></label> : null}
      {action.reasonLimit ? <label className="admin-field"><span>Reason</span><textarea autoFocus={!action.maximum} required maxLength={action.reasonLimit} value={reason} onChange={(event) => setReason(event.target.value)} /></label> : null}
      {failed ? <p role="alert">The change could not be saved. Your entries are still here.</p> : null}
      <div className="class-modal-actions">
        <button className="button button--secondary" autoFocus={!action.maximum && !action.reasonLimit} type="button" disabled={saving} onClick={close}>Cancel</button>
        <button className="button button--primary" disabled={saving} type="submit">{saving ? 'Saving…' : action.button}</button>
      </div>
    </form>
  </dialog>
}

export function GradebookNavigationDialog({ stay, discard, save, saving, canSave, message }: {
  stay: () => void; discard: () => void; save: () => void; saving: boolean; canSave: boolean; message: string
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])
  return <dialog ref={dialog} className="gradebook-action" role="alertdialog" aria-labelledby="gradebook-navigation-title" onCancel={(event) => {
    event.preventDefault()
    if (!saving) stay()
  }}>
    <h2 id="gradebook-navigation-title">Unsaved grades</h2>
    <p>Save or discard your score edits before leaving this grading context.</p>
    {message ? <p role="status">{message}</p> : null}
    <div className="class-modal-actions">
      <button className="button button--secondary" autoFocus disabled={saving} type="button" onClick={stay}>Stay</button>
      <button className="button button--secondary" disabled={saving} type="button" onClick={discard}>Discard and leave</button>
      <button className="button button--primary" disabled={saving || !canSave} type="button" onClick={save}>Save and leave</button>
    </div>
  </dialog>
}
