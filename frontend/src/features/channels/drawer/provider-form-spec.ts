export interface ProviderExtraSettingSpec {
  key: 'aws_region' | 'api_version'
  id: string
  labelKey: string
  hintKey: string
  placeholder: string
}

export interface ProviderFormSpec {
  apiBaseHintKey?: string
  endpointNoteKey?: string
  credentialPlaceholder: string
  credentialHintKey?: string
  extraSetting?: ProviderExtraSettingSpec
  modelsHintKey?: string
}

const DEFAULT_FORM_SPEC: ProviderFormSpec = {
  credentialPlaceholder: 'sk-...',
}

/// 各协议在渠道表单里的提示文案与扩展连接参数表（新增协议只需补条目，无需改 JSX 分支）。
const PROVIDER_FORM_SPECS: Record<string, ProviderFormSpec> = {
  azure: {
    apiBaseHintKey: 'admin:azureApiBaseHint',
    credentialPlaceholder: 'sk-...',
    extraSetting: {
      key: 'api_version',
      id: 'd-api-version',
      labelKey: 'admin:azureApiVersion',
      hintKey: 'admin:azureApiVersionHint',
      placeholder: '2024-10-21',
    },
    modelsHintKey: 'admin:azureModelsHint',
  },
  bedrock: {
    apiBaseHintKey: 'admin:bedrockApiBaseHint',
    credentialPlaceholder: 'AKIA…:SECRET[:SESSION_TOKEN]',
    credentialHintKey: 'admin:bedrockCredentialHint',
    extraSetting: {
      key: 'aws_region',
      id: 'd-aws-region',
      labelKey: 'admin:bedrockRegion',
      hintKey: 'admin:bedrockRegionHint',
      placeholder: 'us-east-1',
    },
  },
  vertex: {
    apiBaseHintKey: 'admin:vertexApiBaseHint',
    credentialPlaceholder: '{"type":"service_account",…}',
    credentialHintKey: 'admin:vertexCredentialHint',
  },
  codex: {
    endpointNoteKey: 'admin:codexEndpointHint',
    credentialPlaceholder: 'sk-...',
  },
}

export function providerFormSpec(provider: string): ProviderFormSpec {
  return PROVIDER_FORM_SPECS[provider] ?? DEFAULT_FORM_SPEC
}
