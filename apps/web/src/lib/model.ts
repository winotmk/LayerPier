import { NANO_BANANA_3, type CatalogModel, type GenerateParams, type NodeEdit } from '@aiw/contracts';
import { incompatibleFields } from '@aiw/domain';

/** 切换模型只重置不兼容的选项，保留每个节点自己的提示词和其余设置。 */
export function modelEdit(params: GenerateParams, model: CatalogModel, inputCount: number) {
  const changes: NonNullable<NodeEdit['params']> = {};
  const issues = incompatibleFields(params, model.capabilities, inputCount);
  for (const { field } of issues) {
    if (field === 'inputs') continue;
    changes[field] = field === 'count' ? model.capabilities.maxOutputs : null;
  }
  return { issues, changes };
}

export function preferredModel<T extends CatalogModel>(models: T[], preferred = defaultModelId()) {
  return models.find((model) => model.id === preferred)
    ?? models.find((model) => model.protocol === 'gemini' && model.externalId === NANO_BANANA_3)
    ?? models[0];
}

export function defaultModelId() {
  try {
    return localStorage.getItem('layerpier.defaultModel');
  } catch {
    return null;
  }
}
