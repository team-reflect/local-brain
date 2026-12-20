import { useState, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import grove from '../../../assets/app-icon-grove.svg'
import { Button } from '../../components/button'
import { TaskCreateDialog } from '../../components/task-create-dialog'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { Checkbox } from '../../components/ui/checkbox'

/** Start with a real task or explore a fictional example held entirely in this view. */
export function FirstTask({ onCreated }: { onCreated: (id: string) => void }): ReactNode {
  const [creating, setCreating] = useState(false)
  const [preview, setPreview] = useState(false)
  const [done, setDone] = useState(false)
  return (
    <section className="flex flex-col items-center gap-3 py-[7vh] text-center">
      <img src={grove} className="lb-grove-icon size-14" alt="" />
      <h2 className="text-2xl font-semibold tracking-tight">What’s on your mind?</h2>
      <p className="max-w-80 text-balance text-muted-foreground">
        Start with one thing you want to remember. Your assistant can add more later.
      </p>
      <Button className="mt-1" variant="primary" onClick={() => setCreating(true)}>
        <Plus size={16} /> Add your first task
      </Button>
      <Button
        variant="ghost"
        className="text-primary"
        onClick={() => {
          setDone(false)
          setPreview(true)
        }}
      >
        Explore a sample brain
      </Button>
      {creating && (
        <TaskCreateDialog open compact onClose={() => setCreating(false)} onCreated={onCreated} />
      )}
      <Dialog open={preview} onOpenChange={setPreview}>
        <DialogContent placement="center" className="w-[460px] max-w-[94vw] gap-4 p-6">
          <div>
            <DialogTitle className="text-xl">Sample brain</DialogTitle>
            <DialogDescription>These fictional records stay out of your brain.</DialogDescription>
          </div>
          <div className="space-y-1">
            <h3 className="font-semibold">Daily brief</h3>
            <p>
              {done
                ? 'The print proof is approved. Maya can send the invitations.'
                : 'Review the print proof by noon so Maya can send the invitations today.'}
            </p>
          </div>
          <label className="flex items-center gap-2 rounded-xl bg-secondary p-3">
            <Checkbox checked={done} onCheckedChange={(value) => setDone(value === true)} />
            Review the print proof
          </label>
          <details>
            <summary className="font-medium text-primary">View source · Maya’s email</summary>
            <p className="mt-2">
              Can you approve the proof by noon? I’ll send the invitations this afternoon.
            </p>
            <p className="mt-1 text-xs text-muted-foreground">Project · Gallery opening</p>
          </details>
          <Button className="self-end" onClick={() => setPreview(false)}>
            Back to Today
          </Button>
        </DialogContent>
      </Dialog>
    </section>
  )
}
