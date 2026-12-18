// Operations panel wording. 敬体; explanations ≤ 40 字 (ux-design §10).
import { localized } from '../../shell/language'
import { operationsTextEn } from './copy.en'

export const operationsTextJa = {
  label: (name: string) => `${name}の作業`,
  none: 'このアプリで任されている作業はありません。',
  noneBody: '作業が必要なときは、プロジェクトの管理者に依頼してください。',
}

export const operationsText = localized({ ja: operationsTextJa, en: operationsTextEn })
