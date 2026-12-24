/**
 * Compatibility path for `extraction/apply-entities.ts`. The planners live with
 * their domains; import them from there and delete this file once extraction does.
 */
export { planOrganizationInsert } from '../domains/organizations/profile-records'
export { planPersonInsert } from '../domains/people/profile-records'
