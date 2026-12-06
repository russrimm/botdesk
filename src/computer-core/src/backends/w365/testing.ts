/** Test doubles for the Windows 365 for Agents back-end. Not part of the production barrel. */
export { FakeW365Service } from './fake-server';
export type { FakeSession, FakeW365Options, RecordedHttp, RecordedMcp } from './fake-server';
export { FakeGateway } from './fake-gateway';
export type { FakeGatewayOptions, GatewayMcpSession } from './fake-gateway';
export { FakeCloudPc, FAKE_HOME, FAKE_TEMP, resolveFakePath } from './fake-desktop';
export type { DesktopEvent, FakePythonOptions, ToolStyle } from './fake-desktop';
export { FakeElement, FakePage } from '../foundry-browser/fake-pages';
export type { FakeElementSpec, FakePageSpec, FakeRole } from '../foundry-browser/fake-pages';
