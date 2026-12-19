export {
  listPeople,
  getPerson,
  getSelf,
  listPersonAffiliations,
  listDirectoryAffiliations,
  type DirectoryAffiliation,
  listPersonEmails,
  listPersonPhones,
  type Person,
  type PersonAffiliation,
  type PersonEmail,
  type PersonPhone,
  type PeopleSort,
  type ListPeopleOptions,
  type GetPersonOptions,
} from './getters'
export {
  createPerson,
  updatePerson,
  archivePerson,
  type NewPerson,
  type PersonPatch,
} from './setters'
export {
  upsertSelfProfile,
  type UpsertSelfProfileInput,
  type UpsertSelfProfileResult,
} from './self'
