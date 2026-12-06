/** Test doubles for the Playwright Workspaces back-end. Not part of the production barrel. */
export { FakePlaywrightWorkspaces } from './fake-server';
export type { FakeFailure, FakeSecretStore, FakeSession, FakeWorkspaceOptions, RecordedMessage } from './fake-server';
export { FakeElement, FakePage } from './fake-pages';
export type { FakeElementSpec, FakePageSpec, FakeRole } from './fake-pages';
