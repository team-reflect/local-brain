import { expect, it } from 'vitest'
import { indexDirectory } from './directory-index'

it('counts distinct people, keeps the primary title and only lists current colleagues', () => {
  const role = {
    personId: 'p1',
    personName: 'Jules',
    organizationId: 'o1',
    organizationName: 'Northwind',
    title: 'Designer',
    isCurrent: 1,
  }
  const index = indexDirectory([
    role,
    { ...role, title: 'Advisor' },
    { ...role, organizationId: 'o2', organizationName: 'Cinder' },
    { ...role, personId: 'p2', personName: 'Kim', isCurrent: 0 },
  ])
  expect(index.members.get('o1')?.size).toBe(2)
  expect(index.companies.get('p1')).toBe('Northwind')
  expect(index.companies.has('p2')).toBe(false)
  expect(Array.from(index.colleagues.get('o1')?.values() ?? [])).toEqual([
    { id: 'p1', kind: 'person', title: 'Jules', subtitle: 'Designer' },
  ])
})
