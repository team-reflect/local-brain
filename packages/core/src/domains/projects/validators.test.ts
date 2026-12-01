import { describe, expect, it } from 'vitest'
import { ValidationError } from '../../validation'
import { validateNewProject, validateProjectPatch } from './validators'

describe('project validators', () => {
  it('squishes required name and trims optional fields on create', () => {
    const clean = validateNewProject({
      name: '  Q3   Launch  ',
      kind: '  product  ',
      summary: '   ',
      notes: '  key milestones  ',
    })

    expect(clean).toEqual({
      name: 'Q3 Launch',
      kind: 'product',
      summary: null,
      notes: 'key milestones',
    })
  })

  it('rejects blank names with ValidationError on create and patch', () => {
    expect(() => validateNewProject({ name: '   ' })).toThrow(ValidationError)
    expect(() => validateProjectPatch({ name: '' })).toThrow(ValidationError)
  })

  it('leaves omitted fields untouched on patch and normalizes provided fields', () => {
    expect(validateProjectPatch({ summary: '  Updated  ', notes: '  ' })).toEqual({
      summary: 'Updated',
      notes: null,
    })
  })
})
