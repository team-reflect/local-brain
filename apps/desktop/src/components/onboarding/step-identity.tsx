import { useState, type ReactNode } from 'react'
import { LockKeyhole, Plus, X } from 'lucide-react'
import { z } from 'zod'
import { usePersonEmails, useSelf, useUpsertSelfProfile } from '../../lib/queries'
import { errorMessage } from '../../lib/utils'
import { useOnboardingModal } from '../../providers/onboarding-modal'
import { Alert } from '../alert'
import { Button } from '../button'
import { Input } from '../ui/input'

/** Review individual addresses before updating the saved self profile. */
export function StepIdentity(): ReactNode {
  const { draft, closeOnboarding, updateDraft } = useOnboardingModal()
  const self = useSelf()
  const saved = usePersonEmails(self.data?.id ?? '', Boolean(self.data))
  const save = useUpsertSelfProfile()
  const { nameDraft, addresses } = draft
  const [checked, setChecked] = useState(false)
  const currentName = self.data?.fullName ?? ''
  const current = [
    ...new Set(
      [self.data?.primaryEmail, ...(saved.data ?? []).map((e) => e.email)].filter(
        (value): value is string => Boolean(value),
      ),
    ),
  ]
  const name = nameDraft ?? currentName
  const emails = addresses?.values ?? (current.length ? current : [''])
  function setEmails(values: string[]): void {
    updateDraft({ addresses: { before: addresses?.before ?? current, values } })
  }
  const normalized = emails.map((email) => email.trim().toLowerCase())
  const filled = normalized.filter(Boolean)
  const invalidName = !name.trim() && (filled.length > 0 || Boolean(currentName))
  const busy = self.isPending || Boolean(self.data && saved.isPending) || save.isPending
  const loadError = self.error ?? saved.error
  const errors = normalized.map((email, index) => {
    if (!email) return null
    if (!z.email().safeParse(email).success) return 'Enter a complete email address.'
    return normalized.indexOf(email) !== index ? 'This address is already listed.' : null
  })

  function advance(): void {
    updateDraft({
      step: 2,
      nameDraft: undefined,
      addresses: undefined,
      ...(nameDraft !== undefined || addresses ? { copiedAt: null } : {}),
    })
  }

  function submit(): void {
    setChecked(true)
    if (busy || loadError || invalidName || errors.some(Boolean)) return
    if (name.trim() === currentName && filled.join() === current.join()) {
      advance()
      return
    }
    // A per-call callback is detached when Finish later unmounts this step.
    save.mutate(
      {
        fullName: name.trim(),
        emails: filled,
        removeEmails: (addresses?.before ?? []).filter(
          (email) => !filled.includes(email.toLowerCase()),
        ),
      },
      { onSuccess: advance },
    )
  }

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <div className="lb-setup-content space-y-6">
        <p>Your name and email help Local Brain recognize you in conversations and meetings.</p>
        <fieldset disabled={busy || Boolean(loadError)} className="space-y-4">
          <label className="block space-y-2 font-medium">
            <span className="block">Your name</span>
            <Input
              value={name}
              autoComplete="name"
              placeholder="Full name"
              className="h-10"
              aria-invalid={checked && invalidName}
              onChange={(event) => updateDraft({ nameDraft: event.target.value })}
            />
          </label>
          {checked && invalidName && (
            <span role="alert" className="text-destructive">
              Enter your full name to save your identity details.
            </span>
          )}
          {emails.map((email, i) => (
            <div key={i}>
              <label htmlFor={`setup-email-${i}`} className="mb-2 block font-medium">
                {i === 0
                  ? emails.length > 1
                    ? 'Primary email'
                    : 'Email address (optional)'
                  : `Email address ${i + 1}`}
              </label>
              <div className="flex items-center gap-1">
                <Input
                  id={`setup-email-${i}`}
                  value={email}
                  type="email"
                  className="h-10"
                  placeholder="name@example.com"
                  aria-invalid={checked && Boolean(errors[i])}
                  aria-describedby={checked && errors[i] ? `email-error-${i}` : undefined}
                  onChange={(event) =>
                    setEmails(emails.map((e, j) => (j === i ? event.target.value : e)))
                  }
                />
                {emails.length > 1 && (
                  <Button
                    variant="ghost"
                    aria-label={`Remove address ${i + 1}`}
                    onClick={() => setEmails(emails.filter((_, j) => i !== j))}
                  >
                    <X size={15} />
                  </Button>
                )}
              </div>
              {checked && errors[i] && (
                <span role="alert" className="text-destructive" id={`email-error-${i}`}>
                  {errors[i]}
                </span>
              )}
            </div>
          ))}
          <Button
            variant="ghost"
            className="px-0 text-primary"
            onClick={() => {
              setEmails([...emails, ''])
              requestAnimationFrame(() =>
                document.getElementById(`setup-email-${emails.length}`)?.focus(),
              )
            }}
          >
            <Plus size={15} /> Add another address
          </Button>
        </fieldset>
        <p className="flex gap-2 text-xs">
          <LockKeyhole size={15} className="shrink-0" />
          Saved in this brain on your Mac. Adding an address here doesn’t give Local Brain access to
          your inbox.
        </p>
        {(loadError || save.error) && (
          <Alert variant="error">{errorMessage(loadError ?? save.error)}</Alert>
        )}
      </div>
      <div className="lb-setup-footer">
        <Button
          variant="ghost"
          onClick={() => {
            updateDraft({ step: 1 })
            closeOnboarding()
          }}
        >
          Skip for now
        </Button>
        <Button variant="primary" type="submit" disabled={busy || Boolean(loadError)}>
          Continue
        </Button>
      </div>
    </form>
  )
}
