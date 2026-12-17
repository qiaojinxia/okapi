// Model editor copy is kept together, separate from the shared statistics language pack.
export const modelPresetZh = {
  vendorFilter: '预设供应商', allVendors: '全部供应商',
  vendors: { OpenAI: 'OpenAI', Anthropic: 'Anthropic · Claude', Google: 'Google · Gemini', DeepSeek: 'DeepSeek', Alibaba: '阿里云 · Qwen', Moonshot: '月之暗面 · Kimi' },
  placeholder: '搜索主流模型，或输入自定义模型 ID',
  customHint: '没有匹配预设，可保留此 ID 并手动配置。',
  customResetHint: '改为自定义 ID 会清除预设规格和缓存倍率，但保留输入／输出价格。',
  selectHint: '当前范围 {{n}} 个预设；选择后带入规格与已核实的缓存倍率，不改输入／输出单价。仅输入名称不会自动套用。',
  applied: '已带入预设规格 · 展开可调整', referenceOnly: '官方参考 · 不自动覆盖现有配置',
  source: '官方规格 · 核对 {{date}}', pricingSource: '价格来源', ttls: '官方缓存时长：{{values}}',
  priceReference: '标准参考价：输入 ${{input}} / 输出 ${{output}} · USD / 1M',
  snapshotId: '{{vendor}} · 快照 ID',
  applyPrice: '填入参考价', priceExpired: '参考价已过期', conditions: '适用条件与计价说明',
  scope: '预设是人工核对的离线参考，不是实时同步。实际接口和能力取决于渠道；未核实项保持未声明。价格仍需发布，渠道需单独配置。',
  cachePrecision: '缓存折扣相对当前输入价，倍率保留 6 位小数。未核实的倍率按普通输入价格起步；参考价不等于完整上游账单。',
  replaceSpecs: '用预设替换规格',
  replaceHint: '仅替换类型、模态、能力和限制；保留展示名称、说明、所有价格、缓存倍率、服务档位及路由。',
}

export const modelPresetNoticesZh = {
  gpt6: '参考价适用于 Standard 短上下文；超过 272K 输入时官方对整次请求加价，另有工具及服务层级费用。此按钮不会配置这些规则。',
  gpt61Tools: 'GPT-6.1 Sol 工具调用需要 Responses；Chat Completions 不支持工具调用。',
  gpt6Tools: 'GPT-6 Sol / Luna 工具调用请使用 Responses；Chat Completions 函数调用需要 reasoning_effort=none。',
  gpt61TerraTools: 'GPT-6.1 Terra 工具调用需要 Responses。',
  gpt6LongCache: '缓存写入参考价按 30 分钟留存（输入价 1.25 倍）；官方 12 小时留存的写入是输入价 2.5 倍，网关不区分留存时长，统一按缓存写入倍率计。',
  gemini: '参考价仅覆盖文本输入／输出；音频输入、显式缓存按小时存储及搜索可能单独收费，请核对渠道支持与高级计价。',
  geminiLegacy: 'Gemini 2.5 当前要求上游账号已有使用记录，预设不保证新账号可调用。',
  geminiPro: 'Gemini 2.5 Pro 参考价适用于不超过 200K 输入；长上下文还有不同的输出加价，需要单独配置。',
  geminiPromotion: '该参考价有效至 2026-12-31；过期促销价不可再填入。',
  imagePricing: '图像生成可能按图片输出 Token、分辨率或张数收费。请配置实际计费模式和图像输出价格，文本输出价不等于图片价格。',
  subscriptionImages: 'GPT 订阅号渠道也能接这个模型：在渠道的模型列表里勾上即可。订阅号画图不返回 Token 用量，请按张（按次）计价；按其它方式计价时请求不会派给订阅号。',
  deepseek: '参考价使用官方高峰价格，低峰为一半；预设不会按时段自动切价。',
  regional: 'Qwen 价格受部署区域和输入长度影响；请按实际上游区域配置价格与缓存倍率。',
  kimiCache: 'Kimi K3 支持 5m / 1h 缓存；仅核实了时长支持，未取得明确倍率，不套用 Claude 缓存折扣。',
  partial: '只填入已核实规格；未声明的输出限制和缓存倍率请与实际上游核对。',
}

/// 内置价目目录（LiteLLM 社区价目表）的建议：只是输入辅助，点了才进表单草稿。
export const modelCatalogZh = {
  title: '目录建议', unverified: 'LiteLLM 社区价目表 · 未经核对',
  snapshot: '快照 {{date}}', source: '价格来源',
  matched: '匹配条目 {{key}} · {{provider}}',
  priceLine: '输入 ${{input}} / 输出 ${{output}} · USD / 1M',
  priceLineInput: '输入 ${{input}} · USD / 1M',
  cacheRead: '缓存读 {{value}}×', cacheWrite: '缓存写 {{value}}×', cacheWrite1h: '1 小时缓存写 {{value}}×',
  perCall: '按次价 ${{price}} / 次',
  unsupported: '目录按秒或其他单位计价，Okapi 的计价方式表达不了，不能直接填入；规格仍可带入。',
  limitsContext: '输入上限 {{context}}', limitsOutput: '输出上限 {{output}}',
  applyPrice: '填入建议价', applyPerCall: '填入按次价', applySpecs: '带入规格',
  needsRatio: '先把计价方式切到匹配的一种再填入。',
  none: '目录里没有这个名字。只按完整名字匹配，不做近似猜测，可以手动配置。',
  failed: '目录查询失败，不影响手动配置。',
  scope: '目录是社区维护的参考数据，可能滞后或有误，只含标准档价格。点击只改表单草稿；保存并发布后价格才生效，计费以发布的价簿快照为准。',
  deprecatedPast: '目录标注该模型已于 {{date}} 弃用，请确认上游是否仍可用。',
  deprecatedFuture: '目录标注该模型将于 {{date}} 弃用。',
  alternatives: '同名条目还有',
  notes: {
    long_context: '超过 {{above_tokens}} token 的请求另有加价：输入 ${{input_per_1m}} / 输出 ${{output_per_1m}}（USD / 1M）。建议价不含这条规则，需要的话单独配置。',
    service_tiers: '目录还列有 {{tiers}} 档价格；建议价只含标准档。',
    reasoning_price: '推理 token 在目录里单独计价：${{output_per_1m}} / 1M。',
    audio_price: '音频 token 在目录里单独计价：输入 ${{input_per_1m}} / 输出 ${{output_per_1m}}（USD / 1M）。',
    per_second: '目录按秒计价：输入 ${{input_usd}} / 输出 ${{output_usd}}（USD / 秒）。',
    free: '目录标注该模型免费（价格为 0）。',
    no_price: '目录没有这个条目的价格，只有规格。',
  },
  deviation: '{{lane}}价是{{source}}的 {{ratio}}×，请确认不是录错（加价、折扣属正常，小数点和单位错位才要拦）。',
  deviationSourcePreset: '核对过的参考价', deviationSourceCatalog: '目录建议价',
}

export const modelEditorZh = {
  capabilitiesEmpty: '未声明常用能力。选择模型预设可自动带入，也可按需调整个别标签。',
  editCapabilities: '调整常用标签', retainedCapabilities: '其他预设或历史能力声明保留，不需逐项配置。',
  rateAvailabilityHint: '根据当前模态和能力声明，明确不适用的价格项已禁用；未声明项仍可填写。禁用不会清空已有数值，也不会改变渠道能力。',
  noImageInput: '当前声明不支持图像输入', noAudioInput: '当前声明不支持音频输入',
  noImageOutput: '当前声明不支持图像输出', noAudioOutput: '当前声明不支持音频输出',
  noPromptCache: '当前声明不支持提示缓存',
}

export const modelAdminZh = {
  admin: {
    modelPreset: modelPresetZh,
    modelPresetNotices: modelPresetNoticesZh,
    modelCatalog: modelCatalogZh,
    modelPriceOverview: {
      title: '计费一览（USD / 百万 Token）',
      input: '输入', output: '输出', cacheRead: '缓存读取',
      cacheWrite5m: '缓存写入 5 分钟', cacheWrite1h: '缓存写入 1 小时',
      official: '官方 {{price}}', officialTitle: '预设核对的官方标价；与售价不同时标黄',
      markup: '售价为官方 ×{{ratio}}',
      hint: '按当前倍率实时换算，未单独设置的时长档按通用写入倍率；分组折扣与计费规则另行生效。',
    },
    modelSimple: {
      drawerHint: '先选模型预设，再配置价格；自定义模型可手动填写。价格保存为草稿，发布后生效。',
      ratioEditor: '模型倍率',
      unavailableTitle: '不适用项（{{n}}）', billingNotes: '计价规则',
      baseHint: '基于 ${{price}} / 1M 自动换算倍率；基准价变动会同步影响单价。',
      metadataTitle: '模型信息', advancedTitle: '计价与路由', modalTitle: '多模态',
      specs: '基本规格', caps: '能力标签', template: '套用模板',
      ratioShort: '倍率', cacheShort: '缓存', modalShort: '多模态', tiersShort: '档位', fallbackShort: '降级',
      tiers: '服务档位', fallback: '降级链', edited: '已修改',
      thousands: '{{value}}K', contextBrief: '上下文 {{value}}', outBrief: '输出 {{value}}', capabilityCount: '{{n}} 项能力声明',
      noSpecs: '未声明规格', specsSet: '已填写规格', defaultRules: '默认规则', readRate: '缓存读 ×{{rate}}', writeRate: '写 ×{{rate}}',
      ratioBrief: '模型 ×{{model}} · 补全 ×{{completion}}', independentCount: '独立时长 {{n}} 项',
      modalityCount: '{{n}} 项多模态倍率', tierCount: '{{n}} 个档位', fallbackCount: '{{n}} 个降级模型',
      oldValues: '保留历史值', cacheRead: '缓存读取', cacheWrite: '通用写入', cache5m: '写入 · 5 分钟', cache1h: '写入 · 1 小时',
      inheritedRate: '继承 ×{{rate}}', cacheHelp: '倍率相对文本输入单价。时长倍率留空则继承通用写入，填 0 表示免费。',
      ratioHelp: '输入单价由基准价与模型倍率决定。补全倍率相对输入单价计算。',
      invalidRates: '{{section}}：请输入非负倍率，最多 6 位整数、6 位小数。',
      invalidLimits: '上下文和最大输出须为正整数（不超过 2,147,483,647）或留空。',
      invalidTiers: '服务档位：名称不可重复或超过 64 个字符，请检查档位和倍率。',
      inactiveInvalid: '存在无效倍率。请切回对应的计费模式，或检查模型能力声明后修正。',
    },
  },
  // 模型规格的字段名公开价目页也要显示，放在 catalog 命名空间
  catalog: {
    modelMeta: {
      ...modelEditorZh,
      capabilities: '常用能力标签',
      capabilitiesHint: '用于目录展示和价格输入项联动，不会启用接口、强加请求参数或改变计费及渠道协议；实际支持以渠道为准。',
    },
  },
}

/** Compose only model editor keys into the zh base pack; other namespaces stay as they are. */
export function withModelMetaZh<T extends { catalog: { modelMeta: object } }>(base: T) {
  return { ...base, catalog: { ...base.catalog, modelMeta: { ...base.catalog.modelMeta, ...modelAdminZh.catalog.modelMeta } } }
}

/** Compose only model editor keys into the zh admin namespace; other admin keys stay as they are. */
export function withModelAdminZh<T extends { modelSimple: object }>(admin: T) {
  return { ...admin, ...modelAdminZh.admin, modelSimple: { ...admin.modelSimple, ...modelAdminZh.admin.modelSimple } }
}
