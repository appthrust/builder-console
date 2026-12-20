import { localized } from '../../shell/language'
import { textEn } from './copy.en'

// Wizard strings not in src/copy (product vocabulary only, ux-design §4).
export const textJa = {
  /** Console admins fix missing setup themselves (non-admins see copy.create.missing). */
  missingAdmin: (labels: string) => `${labels}がまだ用意されていません。「基盤の設定」で用意してください。`,
  domainPending: '公開用のドメインは準備中です。準備ができると、この画面で作成を始められます。',
  openPlatform: '基盤の設定を開く',
  aiGroup: (name: string) => `AI で作るアプリの所属：${name}`,
  intentOverflow: (limit: number, excess: number) => `${limit} 字以内にするには、あと ${excess} 字削ってください。`,
  sharePreview: 'この設定で見える人',
  creatingHint: '終わるとアプリの画面に移ります。このままお待ちください。',
  abandon: 'やめる',
  chooseTemplate: 'ひな形を選び直す',
  fix: '直す',
  fieldError: {
    template: 'ひな形を確認してください。',
    existing: 'GitHub の置き場を選び直してください。',
    destination: 'URL になる名前を確認してください。',
  },
  alreadyCreated: (name: string) => `this app was already created as "${name}"; finish it with that URL name`,
  sourceUnavailable: 'source connections unavailable',
  destinationUnavailable: 'repository destination unavailable',
  /** A new ひな形 attempt found, before sending anything, a repository with its name where it would go (the wizard returns to the URL name). */
  repositoryNameTaken: 'この作成先には同じ名前の置き場がすでにあります',
  /** Where a new repository goes (Platform's resolved repository destination); never its reason or message. */
  destination: {
    blocked: '新しい置き場の作成先が決まっていないため、AI やテンプレートからは作れません。プロジェクトの管理者に設定を依頼してください。',
    repository: '新しく作る置き場',
    image: 'アプリの保管場所',
    imageChecking: '確認しています…',
    imageUnknown: '確認できませんでした',
    changedTitle: '置き場の作成先が変わりました',
    changed: 'まだ何も作っていません。上の「新しく作る置き場」と「アプリの保管場所」を新しい作成先にしました。確かめてから「作る」を押してください。',
    mismatchTitle: '置き場の作成先を確かめられませんでした',
    mismatch: 'まだ何も作っていません。最新の作成先を表示しました。確かめてから、もう一度作ってください。続くときは管理者に相談してください。',
    /** A repository already made (or adopted) by an earlier attempt: the next attempt uses it where it is. */
    created: '作成済みの置き場',
    createdNote: 'この置き場は前回の操作で作成済みです。続きは、この置き場とアプリの保管場所で作ります。',
    /** A repository a readback found and the user chose as the earlier attempt's: used, never deleted from here. */
    found: '選んだ置き場',
    foundNote: '前回の操作で作られたものとして選んだ置き場です。続きは、この置き場とアプリの保管場所で作ります。この画面からこの置き場を削除することはありません。',
    /** An earlier create whose outcome is unknown: the next attempt resends it exactly, to where it went. */
    pending: '前回作ろうとした置き場',
    pendingNote: '前回の作成の結果がまだ分かりません。二重に作らないよう、続きは前回と同じ内容をもう一度送って確かめます。ほかの作成先や名前では作りません。',
    retainedChecking: '作成済みの置き場を確認しています…',
    retainedUnknown: '前回の置き場がどこにあるかを表示できないため、続きから作れません。「最初から作り直す」を選ぶと、その置き場は使わずに、いまの作成先へ新しく作ります。前回の置き場は削除せず、そのまま残ります。',
    startOver: '最初から作り直す',
    /** A kept repository the next attempt will not use, and that this console never deletes (it may be someone else's). */
    leftInPlace: (where?: string) => `${where ? `前回の置き場「${where}」` : '前回の置き場'}は、今回の内容では使いません。この画面からは削除せず、そのまま残ります。`,
  },
  /**
   * A readback found a repository (or app) with the earlier attempt's name where it was sent. Platform's answer does not
   * say which request made it, so it is not used until the user chooses; nothing is sent meanwhile. Its creation time
   * (基盤の時計) and when this console sent the earlier request (this device's clock) are shown side by side, never
   * judged: the two clocks may differ.
   */
  candidate: {
    title: '前回の操作で作られた可能性がある置き場が見つかりました',
    body: (where: string) => `${where} が見つかりました。名前と作成先は前回の操作と同じですが、前回の操作で作られたものかどうかは確かめられません。ほかの人やほかの操作が同じ名前で作った置き場かもしれません。あなたの置き場か選んでください。選ぶまで何も送りません。`,
    createdAt: (at: string) => `置き場の作成日時（基盤の時計）: ${at}`,
    createdAtUnknown: '置き場の作成日時: 分かりません',
    sentAt: (at: string) => `前回の作成を送った日時（この端末の時計）: ${at}`,
    sentAtUnknown: '前回の作成を送った日時: 記録がありません',
    /** Shown only when, by this device's clock, it was created clearly before the earlier request (`createdBeforeSent`). */
    createdBeforeSent: 'この端末の時計では、前回の作成を送るより前に作られています。同じ名前の、もとからあった置き場かもしれません。ただし端末と基盤の時計はずれていることがあるため、これだけでは決まりません。あなたの置き場かどうかは、あなたが選んでください。',
    /** What choosing it means, matching what app deletion says (copy.app.settings.deleteKeepsRepository / deleteSourceBusy). */
    useMeans: 'この置き場で続けると、アプリはこの置き場をもとに作られます。あとでアプリを削除すると、基盤にあるこの置き場とのつながりも一緒に削除されます（GitHub の置き場は消さずに残ります）。',
    use: 'この置き場で続ける',
    notMine: '自分の置き場ではない',
    stackTitle: '前回の操作で作られた可能性があるアプリが見つかりました',
    stackBody: (name: string) => `アプリ「${name}」が見つかりました。名前とひな形は前回の操作と同じですが、前回の操作で作られたものかどうかは確かめられません。あなたのアプリか選んでください。選ぶまで何も送りません。`,
    useStack: 'このアプリで続ける',
    notMineStack: '自分のアプリではない',
  },
  /**
   * The resend of an earlier, uncertain create was refused, or it cannot be resent exactly. The refusal does not prove
   * the earlier create failed, so nothing more is sent: a readback that finds a candidate lets the user choose it and go
   * on, and only after a readback that did not find it (or the user said its hit is not theirs) may the user explicitly
   * give the earlier create up (`where` = where it went).
   */
  unsettled: {
    title: '前回の作成が受け付けられたかを確かめられません',
    body: (where: string) => `前回 ${where} を作ろうとした操作の結果を確かめられません。作られている、または後から作られる可能性があるため、二重に作らないよう、ここからは何も送りません。「最新の状態を確認する」で見つかったものがあなたのものなら、それで続きを作れます。`,
    previous: '前回の作成先',
    repository: (repository: string, image?: string) => image ? `「${repository}」（アプリの保管場所 ${image}）` : `「${repository}」`,
    app: (name: string) => `アプリ「${name}」`,
    notFound: (where: string) => `前回の操作による ${where} はまだ見つかりません。少し待ってから、もう一度確認できます。前回の操作をあきらめて作り直すこともできますが、前回の操作によって後から ${where} が作られることがあり、そのときは二つになります。`,
    /** After the user said a readback's hit is not theirs: it is not used, and can be looked at again (`reconsider`). */
    notMine: '見つかった同じ名前のものは、あなたのものではないと選んだため使いません。選び直すときは「見つかったものをもう一度見る」を押してください。その作成先ではこの名前がすでに使われているため、作り直すときは別の名前にしてください。',
    reconsider: '見つかったものをもう一度見る',
    startOver: '前回の操作をあきらめて作り直す',
  },
  /** A create step answered 2xx with an answer this console cannot read: it may have happened (never resent blindly). */
  unconfirmed: {
    title: '作成の結果を確認できませんでした',
    body: '作成の操作は届いているかもしれません。同じものを二重に作らないよう、最新の状態を確かめてから続けてください。',
    confirm: '最新の状態を確認する',
    stillUnknown: 'まだ最新の状態を確認できません。少し待ってから、もう一度確認してください。',
  },
  /**
   * The 自分だけ ひな形 launch through Platform's application lifecycle (launch.ts). Creation being accepted and finished
   * is one thing; the first build and the URL becoming reachable follow on the app page.
   */
  launch: {
    phase: {
      waiting: '基盤の準備を待っています…',
      application: 'アプリを登録し、あなたを管理者にしています…',
      source: '置き場を用意しています…',
      stack: 'アプリを組み立てています…',
      access: 'サインインした人だけが開けるようにしています…',
      cancelling: '作成を取り消しています…',
    },
    hint: '作成が終わるとアプリの画面に移ります。最初のビルドと URL の準備は、そのあとアプリの画面で進みます。',
    /** Each stage as the notices name it. */
    stage: {
      pending: '基盤の準備待ち', application: 'アプリの登録', source: '置き場の用意', stack: 'アプリの組み立て', access: '開ける人の設定',
      ready: '作成済み（アプリの画面への登録待ち）', blocked: '停止中', cancelling: '取り消し中', cancelled: '取り消し済み', deleting: '削除中', deleted: '削除済み',
    },
    checking: '作成の状態を確認しています…',
    readFailed: '最新の状態を確認できませんでした。表示は前回確認したときのものです。',
    stageNow: (stage: string) => `いまの段階: ${stage}`,
    unknown: {
      title: '作成の依頼の結果が分かりません',
      body: '依頼は基盤に届いているかもしれません。「続きから作る」を押すと、同じ依頼をもう一度送って確かめます。二重に作られることはありません。',
    },
    held: {
      title: '前回の作成の依頼を確かめられません',
      body: '同じ依頼をもう一度送りましたが、基盤に断られました。前回の依頼でアプリが作られている、または後から作られる可能性があるため、新しい依頼は送りません。権限など断られた原因が解消してから「続きから作る」を押すと、前回と同じ依頼をもう一度送って確かめます。',
    },
    running: { title: '作成の途中です', body: '「続きから作る」を押すと、ここから続けます。作成を取り消すこともできます。' },
    waiting: { title: '基盤の準備を待っています', body: '準備に時間がかかっています。少し待ってから「続きから作る」を押してください。作成を取り消すこともできます。' },
    blocked: { title: '作成が止まりました', body: '基盤で作成を続けられなくなりました。原因が解消してから「続きから作る」で再開するか、作成を取り消してください。' },
    ready: { title: 'アプリはできています', body: 'アプリの画面に登録するところで止まりました。「続きから作る」で、登録だけを続けます。' },
    cancel: '作成を取り消す',
    cancelConfirm: 'この作成で作ったものを片付けて、作成をやめます。元には戻せません。',
    cancelYes: '取り消す',
    cancelNo: '取り消さない',
    cancelling: { title: '作成を取り消しています', body: '取り消しはまだ終わっていません。「取り消しを続ける」で最後まで進めます。', continue: '取り消しを続ける' },
    cancelBlocked: { title: '取り消しを終えられませんでした', body: 'この作成で作ったものの一部を確かめられないため、取り消しが止まっています。プロジェクトの管理者に相談してください。' },
    cancelled: { title: '作成を取り消しました', body: 'この作成で作ったものは片付けました。「作る」を押すと、新しく作り始めます。' },
    cancelledElsewhere: {
      title: 'この作成は取り消されています',
      body: 'ほかの画面で取り消されました。「最初から作り直す」を押すと、この画面の内容で新しく作り始められます。',
      restart: '最初から作り直す',
    },
    otherOperation: 'この作りかけのアプリは、別の作成の操作につながっています。',
    boundElsewhere: 'アプリの画面への登録が、作成したものと一致しませんでした。もう一度試しても続くときは、管理者に相談してください。',
    /** This browser could not save the creation's progress, so nothing was sent (a reload could otherwise repeat it). */
    storage: {
      title: 'このブラウザに作成の途中経過を保存できません',
      body: '途中で画面を読み込み直しても二重に作らないよう、途中経過を保存できるまで何も送っていません。プライベートブラウズをやめるか、このサイトのデータの保存を許可し、ほかのタブを閉じて空きを作ってから、もう一度押してください。',
    },
    /** The Console draft's create got no readable answer: it may exist, so none is made again or picked by its name. */
    draftUnknown: {
      title: 'アプリの登録の結果が分かりません',
      body: 'アプリが登録されている可能性があるため、ここから新しく登録することはしません。下の一覧から、このアプリとして登録されたものを選んで続けてください。見つからないときは、少し待ってから一覧を読み直してください。',
      listLabel: 'あなたの作りかけのアプリ',
      choose: 'このアプリで続ける',
      createdAt: (at: string) => `登録日時: ${at}`,
      loading: '作りかけのアプリを読み込んでいます…',
      loadFailed: '作りかけのアプリを読み込めませんでした。',
      none: '選べる作りかけのアプリはまだありません。',
      reload: '一覧を読み直す',
    },
  },
  loadingDraft: '作成途中のアプリを読み込んでいます…',
  pageTitle: (step: number) => `新しいアプリ (${step}/4)`,
  unsavedChanges: 'アプリの作成はまだ完了していません。このタブでは入力内容が残ることがあります。',
  buildFailed: '作り始められませんでした',
  retryBuild: 'もう一度試す',
  inputKept: '入力した内容は残っています。',
  customizeWithAi: 'AI でカスタマイズ',
  retryTemplate: (name: string) => `AI でカスタマイズ：${name}`,
  /** A resumed creation whose app already exists in a group the caller no longer belongs to: it is not continued (nor moved) here. */
  keptGroup: {
    title: 'このアプリの作成は続けられません',
    body: (group: string) => `作りかけのアプリは「${group}」に属していますが、あなたはもう「${group}」に所属していません。続けるには、管理者にあなたを「${group}」に追加してもらってから、このページを開き直してください。`,
  },
  /** 自分だけ: a ひな形 app without an owning group, where the Project does not require one. */
  personal: {
    option: '自分だけ（所属グループなし）',
    hint: '所属グループを決めずに作ります。最初は自分だけに公開し、改善の提案は受け付けません。所属グループは後から設定で決められ、URL は変わりません。',
    summary: (name: string, share: string) => `「${name}」を所属グループなしで作り、${share}します。`,
    groupName: '所属グループなし',
    shareLater: '所属グループなしで作るアプリは、自分だけに公開して作ります。見せる人は、作ったあとにアプリの設定で選べます。',
    /** Another entry, for a caller who belongs to no group: only a ひな形 can be made without one. */
    templateOnly: '所属しているグループがないため、この方法では作れません。ひな形からなら、自分だけのアプリとして作れます。',
    /** The server answered that this Project now requires a group. */
    groupRequired: 'このプロジェクトでは、アプリに所属グループが必要になりました。所属グループを選んでから、もう一度試してください。',
  },
  noBusinessTemplates: '業務用テンプレートはまだありません。AI と作るか、作ったコードから作れます。',
  fromImage: 'コンテナイメージから',
  prerequisiteSeparator: '・',
  tagSeparator: '、',
  templates: {
    'biz-inventory-postgres': {
      name: '在庫管理',
      lead: '品物の在庫と入出庫を、ひとつの画面で管理します。',
      includes: ['品物の一覧', '入出庫の記録', 'CSV の取り込み・書き出し'] satisfies [string, string, string],
      seed: '品物の在庫と入出庫を管理するアプリを作りたいです。品物の一覧、入出庫の記録、CSV の取り込み・書き出しが必要です。',
    },
    'biz-master-postgres': {
      name: 'マスター管理',
      lead: '取引先や品目など、業務の基本情報をまとめます。',
      includes: ['情報の登録・編集', '検索・絞り込み', 'CSV の取り込み・書き出し'] satisfies [string, string, string],
      seed: '取引先や品目などの基本情報を管理するアプリを作りたいです。登録・編集、検索・絞り込み、CSV の取り込み・書き出しが必要です。',
    },
    'biz-approval-postgres': {
      name: '申請・承認',
      lead: '申請から承認まで、いま誰の確認待ちかが分かります。',
      includes: ['申請の作成', '承認・差し戻し', '確認状況の一覧'] satisfies [string, string, string],
      seed: '社内の申請・承認アプリを作りたいです。申請の作成、承認・差し戻し、確認状況の一覧が必要です。',
    },
    'biz-reservation-postgres': {
      name: '予約・貸出',
      lead: '会議室や備品の空きを見つけて、予約・貸出できます。',
      includes: ['空き状況の確認', '予約の登録', '貸出・返却の記録'] satisfies [string, string, string],
      seed: '会議室や備品の予約・貸出アプリを作りたいです。空き状況の確認、予約、貸出・返却の記録が必要です。',
    },
  },
}

export const text = localized({ ja: textJa, en: textEn })
