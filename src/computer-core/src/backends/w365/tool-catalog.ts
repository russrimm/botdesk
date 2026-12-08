/**
 * Tool catalog of the Windows 365 for Agents MCP server.
 *
 * Tool names and parameters come from the documented catalog (verified):
 *  - https://learn.microsoft.com/microsoft-copilot-studio/mcp-windows-365-agents
 *  - https://github.com/microsoft/windows-365-for-agents/blob/main/docs/mcp-tools.md
 * The two sources disagree on some parameter names (`scroll` takes `deltaX`/`deltaY` in one and `scrollX`/`scrollY` in the
 * other; tabs are addressed by `tabIndex` or `tabId`; `browser_query_text` takes `selector` or `query`). So `tools/list` is
 * read at runtime and each call uses the names the live server declares. The gateway route lists none of them, so there the
 * fallback names matter: validated live, `scroll` takes `scrollX`/`scrollY` and silently ignores `deltaX`/`deltaY`.
 */
import type { McpToolInfo } from './types';

/** Tool names of the Learn catalog, assumed available when `tools/list` cannot be read. */
export const DEFAULT_TOOL_NAMES: ReadonlySet<string> = new Set([
  'move_mouse',
  'click',
  'get_cursor_position',
  'drag_mouse',
  'scroll',
  'type_text',
  'press_keys',
  'take_screenshot',
  'zoom_region',
  'analyze_screen',
  'get_screen_size',
  'list_windows',
  'activate_window',
  'focus_browser',
  'close_window',
  'resize_window',
  'execute_shell_command',
  'execute_python_code',
  'wait_milliseconds',
  'clipboard_read',
  'clipboard_write',
  'list_processes',
  'kill_process',
  'launch_application',
  'get_system_info',
  'browser_navigate',
  'browser_back',
  'browser_forward',
  'browser_reload',
  'browser_get_url',
  'browser_get_title',
  'browser_get_text',
  'browser_get_html',
  'browser_get_page_state',
  'browser_click',
  'browser_type',
  'browser_query_text',
  'browser_wait_for',
  'browser_eval_js',
  'browser_list_tabs',
  'browser_switch_tab',
  'browser_new_tab',
  'browser_close_tab',
  'browser_screenshot',
  'browser_select_option',
  'browser_fill_form',
  'browser_handle_dialog',
  'browser_snapshot',
  'browser_click_ref',
  'browser_type_ref',
  'browser_hover_ref',
  'browser_keypress_ref',
  'browser_set_file_input_ref',
  'get_accessibility_tree',
  'find_ui_element',
]);

export class ToolCatalog {
  private readonly tools = new Map<string, McpToolInfo>();

  constructor(infos: readonly McpToolInfo[] = []) {
    for (const info of infos) this.tools.set(info.name, info);
  }

  /** True when `tools/list` was read. */
  get known(): boolean {
    return this.tools.size > 0;
  }

  has(name: string): boolean {
    return this.known ? this.tools.has(name) : DEFAULT_TOOL_NAMES.has(name);
  }

  /** The parameter name to send: the first candidate the live schema declares, else the first (documented) candidate. */
  param(tool: string, candidates: readonly [string, ...string[]]): string {
    const declared = this.tools.get(tool)?.properties;
    if (declared) {
      const found = candidates.find((candidate) => declared.includes(candidate));
      if (found) return found;
    }
    return candidates[0];
  }

  /** Whether to send an optional parameter: when the schema is known only if declared, else `assume`. */
  supports(tool: string, param: string, assume = false): boolean {
    const declared = this.tools.get(tool)?.properties;
    return declared ? declared.includes(param) : assume;
  }
}
