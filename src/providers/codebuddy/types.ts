// codebuddy provider 公共类型
export interface Credentials {
  accessToken: string;
  refreshToken?: string;
  uid: string;
  domain?: string;
  expiresAt?: number;
  source: "keychain" | "env" | "session-json";
  /** 企业账号 id；有值表示企业账号（走 IP 白名单，不注入设备令牌）。 */
  enterpriseId?: string;
}

export interface ModelInfo {
  id: string;
  name: string;
  vendor?: string;
  maxOutputTokens?: number;
  maxInputTokens?: number;
  supportsToolCall?: boolean;
  supportsReasoning?: boolean;
  supportedEfforts?: string[];
  contextLength?: number;
  temperature?: number;
  tags?: string[];
}

export interface PromptEntry {
  name: string;
  template: string;
  tags?: string[];
}

export interface AgentEntry {
  name: string;
  description?: string;
  instructions?: string;
  models?: string[];
  tools?: string[];
}

export interface ProductConfig {
  endpoint: string;
  productName: string;
  platform: string;
  deploymentType: string;
  /** 扩展（coding-copilot）版本，如 5.1.0；对应旧字段 X-Product-Version。 */
  version: string;
  /** 客户端 IDE 版本（product.json.genieVersion），如 5.1.0；对应 X-IDE-Version / UA 的 IDE 段。 */
  ideVersion?: string;
  /** 内置 agent-harness 版本；用于 User-Agent 的 Agent/CBC 段（取不到则省略）。 */
  harnessVersion?: string;
  models: ModelInfo[];
  agents: AgentEntry[];
  prompts: PromptEntry[];
  authentication?: {
    id?: string;
    type?: string;
    attributes?: Record<string, unknown>;
  };
}

export type Profile = "chat" | "ask" | "craft";

export interface ChatRequest {
  model: string;
  messages: Array<Record<string, any>>;
  stream?: boolean;
  tools?: Array<Record<string, any>>;
  tool_choice?: any;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  reasoning_effort?: string;
  [key: string]: any;
}