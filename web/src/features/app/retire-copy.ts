// Wording for retiring an app that Platform created through its lifecycle (`app.applicationId`).
// Platform's plan entries and blockers are identifiers and English sentences; these say them in the user's words.
import { localized } from '../../shell/language'

const ja = {
  checking: '削除するものを確かめています…',
  previewFailed: '削除するものを確かめられませんでした',
  previewFailedNext: '少し待ってから、もう一度確かめてください。',
  missingStack: 'このアプリの構成が分からないため、削除するものを確かめられません。プロジェクトの管理者に確認してもらってください。',
  removeTitle: '削除するもの',
  retainTitle: '残すもの',
  nothing: 'ありません',
  irreversible: '削除したものは元に戻せません。「残すもの」は削除のあとも残ります。',
  blockedTitle: 'いまは削除できません',
  denied: {
    title: 'このアプリを削除する権限がありません',
    body: '削除できるのは、このアプリを作った人とプロジェクトの管理者です。削除が必要なら、どちらかに依頼してください。',
  },
  // Not 「完全に削除する」: the plan keeps data (the database, the code), so the action is retiring the app.
  confirm: 'アプリを廃止する',
  sending: '廃止しています…',
  unstorable: {
    title: '廃止の依頼を保存できませんでした',
    body: 'このブラウザに依頼を保存できないため、何も送っていません。ブラウザの保存（サイトのデータ）を許可してから、もう一度お試しください。',
  },
  creating: {
    title: 'このアプリはまだ作成の途中です',
    body: '作成の途中では削除できません。アプリのページで作成を再開するか、作成を取り消してください。',
  },
  accepted: {
    title: '削除を受け付けました',
    body: '片づけには少し時間がかかります。少し待ってから「削除を進める」を押してください。「状況を見る」は様子を見るだけで、削除は進みません。',
  },
  stopped: {
    title: '削除が止まっています',
    next: '理由が解消したら「削除を進める」を押してください。消すものを増やしたり、無理に削除したりはしません。',
  },
  unanswered: {
    title: '削除の結果を受け取れませんでした',
    body: '依頼は届いているかもしれません。「同じ依頼で確かめる」を押すと、同じ依頼を送り直して結果を確かめます。二重に削除されることはありません。',
  },
  changed: {
    title: '削除するものが変わりました',
    body: '確かめたときから、アプリの中身が変わりました。この確認では削除しません。削除するものを確かめ直してから、もう一度削除してください。',
  },
  changedDuring: {
    title: '削除の途中で中身が変わりました',
    body: 'このままでは削除を進められません。プロジェクトの管理者に確認してもらってください。',
  },
  recordLeft: {
    title: 'アプリは削除しました',
    body: 'ただ、アプリの一覧からまだ外せていません。「一覧から外す」を押してください。',
  },
  done: {
    title: '削除しました',
    retained: '次のものは残してあります。',
    none: '残したものはありません。',
  },
  receipt: (id: string) => `受付番号: ${id}`,
  actions: {
    advance: '削除を進める',
    observe: '状況を見る',
    resend: '同じ依頼で確かめる',
    review: '確かめ直す',
    removeRecord: '一覧から外す',
    retryPreview: 'もう一度確かめる',
  },
  items: {
    Application: (name: string) => `アプリ本体（${name}）`,
    ApplicationStack: (name: string) => `アプリの構成（${name}）`,
    ApplicationSourceRepository: (name: string) => `コードの置き場とのつながり（${name}）`,
    HTTPPublish: (name: string) => `公開 URL（${name}）`,
    Component: (name: string) => `動いている部品（${name}）`,
    ComponentConnection: (name: string) => `部品どうしのつながり（${name}）`,
    ComponentBackupPolicy: (name: string) => `バックアップの設定（${name}）`,
    ApplicationBranch: (name: string) => `公開の流れ（${name}）`,
    BranchPlacementBinding: (name: string) => `動かす場所の設定（${name}）`,
    ContainerRepository: (name: string) => `イメージの置き場（${name}）`,
    authority: 'このアプリの管理権限',
    domain: 'プロジェクトのドメインと証明書',
    externalCode: (name: string) => `GitHub のコード（${name}）`,
    database: (name: string, period: string) => `データベース（${name}）: プロジェクトが ${period}保管します`,
    days: (count: number) => `${count} 日間`,
    hours: (count: number) => `${count} 時間`,
  },
  blockers: {
    ownership: 'このアプリの持ち主や構成を確かめられません。プロジェクトの管理者に確認してもらってください。',
    foreign: 'このアプリのものを、ほかのアプリや利用先が使っています。使っている人に、つながりを外してもらってください。',
    storage: 'データベースの保護や保管の期間を確かめられません。データベースの管理者に確認してもらってください。',
    changed: 'アプリの中身が変わりました。削除するものを確かめ直してください。',
    busy: 'このアプリでは、別の作成や削除が進んでいます。終わってから削除してください。',
    build: 'ビルドが動いています。終わってから削除してください。',
    source: 'コードの置き場の登録を確かめられません。置き場の管理者に確認してもらってください。',
    delivery: 'このアプリを、まだ使っているものがあります。使っている人に、つながりを外してもらってください。',
    workAreas: 'このアプリの作業場所が残っています。基盤の担当者に片づけてもらってください。',
    other: '削除を止めている理由があります。プロジェクトの管理者に確認してもらってください。',
  },
}

const en: typeof ja = {
  checking: 'Checking what will be deleted…',
  previewFailed: 'Could not check what will be deleted',
  previewFailedNext: 'Wait a moment, then check again.',
  missingStack: 'This app’s setup is unknown, so what will be deleted cannot be checked. Ask a project administrator.',
  removeTitle: 'Will be deleted',
  retainTitle: 'Will be kept',
  nothing: 'Nothing',
  irreversible: 'Deleted items cannot be restored. Items under “Will be kept” remain after the deletion.',
  blockedTitle: 'This app cannot be deleted right now',
  denied: {
    title: 'You cannot delete this app',
    body: 'Only the person who created this app and project administrators can delete it. Ask one of them if it needs to go.',
  },
  confirm: 'Retire app',
  sending: 'Retiring…',
  unstorable: {
    title: 'The retirement request could not be saved',
    body: 'This browser could not save the request, so nothing was sent. Allow this site to store data, then try again.',
  },
  creating: {
    title: 'This app is still being created',
    body: 'It cannot be deleted while it is being created. On the app’s page, resume the creation or cancel it.',
  },
  accepted: {
    title: 'Deletion accepted',
    body: 'Cleaning up takes a while. Wait a moment, then press “Continue deletion”. “Check status” only looks; it does not move the deletion forward.',
  },
  stopped: {
    title: 'The deletion has stopped',
    next: 'Once the reason is resolved, press “Continue deletion”. Nothing more is deleted and nothing is forced.',
  },
  unanswered: {
    title: 'The deletion’s result did not arrive',
    body: 'The request may have arrived. “Check with the same request” sends the same request again to read its result; nothing is deleted twice.',
  },
  changed: {
    title: 'What would be deleted has changed',
    body: 'The app changed after you checked it, so nothing was deleted. Check what will be deleted again, then delete it.',
  },
  changedDuring: {
    title: 'The app changed during the deletion',
    body: 'The deletion cannot continue as it is. Ask a project administrator.',
  },
  recordLeft: {
    title: 'The app was deleted',
    body: 'It is still in the app list, though. Press “Remove from list”.',
  },
  done: {
    title: 'Deleted',
    retained: 'These were kept:',
    none: 'Nothing was kept.',
  },
  receipt: (id: string) => `Receipt: ${id}`,
  actions: {
    advance: 'Continue deletion',
    observe: 'Check status',
    resend: 'Check with the same request',
    review: 'Check again',
    removeRecord: 'Remove from list',
    retryPreview: 'Check again',
  },
  items: {
    Application: (name: string) => `The app itself (${name})`,
    ApplicationStack: (name: string) => `App setup (${name})`,
    ApplicationSourceRepository: (name: string) => `Link to the code repository (${name})`,
    HTTPPublish: (name: string) => `Public URL (${name})`,
    Component: (name: string) => `Running part (${name})`,
    ComponentConnection: (name: string) => `Connection between parts (${name})`,
    ComponentBackupPolicy: (name: string) => `Backup settings (${name})`,
    ApplicationBranch: (name: string) => `Release line (${name})`,
    BranchPlacementBinding: (name: string) => `Where it runs (${name})`,
    ContainerRepository: (name: string) => `Image repository (${name})`,
    authority: 'Who manages this app',
    domain: 'The project’s domain and certificates',
    externalCode: (name: string) => `Code on GitHub (${name})`,
    database: (name: string, period: string) => `Database (${name}): the project keeps it for ${period}`,
    days: (count: number) => `${count} ${count === 1 ? 'day' : 'days'}`,
    hours: (count: number) => `${count} ${count === 1 ? 'hour' : 'hours'}`,
  },
  blockers: {
    ownership: 'This app’s owner or setup cannot be verified. Ask a project administrator to check it.',
    foreign: 'Something else uses part of this app. Ask its owner to disconnect it.',
    storage: 'The database’s protection or retention period cannot be verified. Ask a database administrator to check it.',
    changed: 'The app has changed. Check what will be deleted again.',
    busy: 'Another creation or deletion is in progress for this app. Delete it once that has finished.',
    build: 'A build is running. Delete the app once it has finished.',
    source: 'The code repository’s registration cannot be verified. Ask the repository administrator to check it.',
    delivery: 'Something still uses this app. Ask its owner to disconnect it.',
    workAreas: 'This app still has work areas. Ask the platform team to clear them.',
    other: 'Something is stopping the deletion. Ask a project administrator to check it.',
  },
}

export const retireText = localized({ ja, en })
