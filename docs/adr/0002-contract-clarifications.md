# ADR 0002 草案契约澄清

状态为已采用。按继续实施全量范围的指示，已对齐草案文本。初始 OpenAPI 和实验清单保持原样，正式实验仍待冻结。

| ID | 差异 | 建议 |
| --- | --- | --- |
| C1 | RFC-0002 对标识符使用通用小写规则。特性示例和 JSON Schema 同时支持 `ART-001` 和 `CMS-05`。 | 小写规则适用于特性、路由、操作和权限标识。规则和验收标识按各自的 Schema 保留大小写。 |
| C2 | CMS 文本规定匿名分类只返回名称和 slug。OpenAPI 的 `Category` 包含必填 UUID `id`。公开文章列表使用 `categoryId` 筛选。 | 明确允许匿名分类返回公开 UUID。这样客户端能按现有 OpenAPI 筛选。冻结前更新行为规范，并验证公开响应只有预定字段。 |

另需在框架验证中保留 CMS 规定的 HTTP 428。RFC-0004 的状态码示例可补充该项。

依据见 [共享协议](../../specs/02-protocols.md)、[特性示例](../../contracts/feature.example.json)、[CMS 行为](../../benchmark/01-cms-spec.md)和 [OpenAPI 草案](../../benchmark/cms.openapi.json)。
