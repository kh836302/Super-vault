// ============================================================================
// ধাপ ১, ৩ ও ৪ (Core Ledger, Vault Security, AI Voice, Cloud Backup & Full Bridge)
// ব্যক্তিগত খরচের ট্র্যাকার ও অল-ইন-ওয়ান সুপার অ্যাপ
// ============================================================================

import {
  SupportedCurrency,
  MultiCurrencyExchangeService,
  ReceiptOcrEngine,
  BudgetThresholdEngine,
  ShopInventoryEngine,
  CategoryBudgetState,
} from './super_vault_phase2';
import {
  BankCardSyncEngine,
  UnifiedLocalBankAdapter,
  OpenBankingCardAdapter,
  BankSyncBatchResult,
  LinkedBankAccount,
} from './super_vault_bank_adapter';
import {
  InAppEmailService,
  InAppEmailMessage,
} from './super_vault_inapp_email';
import {
  EncryptedCloudBackupService,
  CloudBackupProvider,
  VaultSnapshotPayload,
  EncryptedBackupEnvelope,
  BackupVersionSummary,
  RestoreVerificationReport,
} from './super_vault_cloud_backup';

// ----------------------------------------------------------------------------
// ১. কোর ট্রানজ্যাকশন লেজার ও ইউনিক কোড ইঞ্জিন (CoreLedgerRepository)
// ----------------------------------------------------------------------------
export type LedgerScope = 'PERSONAL' | 'SHOP';
export type TxnType = 'INCOME' | 'EXPENSE';
export type TxnSource = 'MANUAL' | 'OCR_RECEIPT' | 'BANK_SYNC' | 'EMAIL_PARSER' | 'VOICE_AI' | 'SHOP_POS';

export interface LedgerTransaction {
  id: string;
  txnCode: string; // TXN-YYYYMMDD-XXX
  scope: LedgerScope;
  type: TxnType;
  categoryId: string;
  title: string;
  originalAmount: number;
  currency: SupportedCurrency;
  baseAmountBdt: number;
  occurredAtIso: string;
  source: TxnSource;
  sourceRefId?: string;
  aiValidated: boolean;
  aiAnomalyFlag?: string;
}

export class CoreLedgerRepository {
  private readonly transactions: LedgerTransaction[] = [];
  private readonly dailySeq = new Map<string, number>();
  private readonly sourceDedupe = new Set<string>();

  constructor(
    public readonly fxService: MultiCurrencyExchangeService,
    public readonly budgetEngine: BudgetThresholdEngine
  ) {}

  public generateUniqueCode(dateIso: string): string {
    const key = dateIso.slice(0, 10).replace(/-/g, '');
    const next = (this.dailySeq.get(key) ?? 0) + 1;
    this.dailySeq.set(key, next);
    return `TXN-${key}-${String(next).padStart(3, '0')}`;
  }

  public recordTransaction(params: {
    txnCode?: string;
    scope: LedgerScope;
    type: TxnType;
    categoryId: string;
    title: string;
    amount: number;
    currency: SupportedCurrency;
    occurredAtIso: string;
    source: TxnSource;
    sourceRefId?: string;
    remainingDaysInMonth?: number;
  }): {
    transaction: LedgerTransaction;
    budgetAlert?: CategoryBudgetState;
    duplicateDetected: boolean;
  } {
    if (!Number.isFinite(params.amount) || params.amount <= 0) {
      throw new Error('লেনদেনের পরিমাণ অবশ্যই ০-এর বেশি হতে হবে।');
    }

    if (params.sourceRefId) {
      const refKey = `${params.source}:${params.sourceRefId}`;
      if (this.sourceDedupe.has(refKey)) {
        const existing = this.transactions.find(
          (t) => t.source === params.source && t.sourceRefId === params.sourceRefId
        )!;
        return { transaction: { ...existing }, duplicateDetected: true };
      }
      this.sourceDedupe.add(refKey);
    }

    const { convertedAmount: baseAmountBdt } = this.fxService.convert(
      params.amount,
      params.currency,
      'BDT'
    );

    const sameDaySimilar = this.transactions.find(
      (t) =>
        t.occurredAtIso.slice(0, 10) === params.occurredAtIso.slice(0, 10) &&
        Math.abs(t.baseAmountBdt - baseAmountBdt) < 0.01 &&
        t.categoryId === params.categoryId
    );
    const aiAnomalyFlag = sameDaySimilar
      ? `সম্ভাব্য ডুপ্লিকেট এন্ট্রি: একই দিনে ${sameDaySimilar.txnCode}-এ সমপরিমাণ লেনদেন রয়েছে।`
      : baseAmountBdt >= 50000
      ? 'উচ্চ মূল্যের লেনদেন সতর্কতা (৳ ৫০,০০০+)'
      : undefined;

    const txnCode = params.txnCode ?? this.generateUniqueCode(params.occurredAtIso);
    const tx: LedgerTransaction = {
      id: `led_${this.transactions.length + 1}_${txnCode}`,
      txnCode,
      scope: params.scope,
      type: params.type,
      categoryId: params.categoryId,
      title: params.title,
      originalAmount: params.amount,
      currency: params.currency,
      baseAmountBdt,
      occurredAtIso: params.occurredAtIso,
      source: params.source,
      sourceRefId: params.sourceRefId,
      aiValidated: true,
      aiAnomalyFlag,
    };

    this.transactions.push(tx);

    let budgetAlert: CategoryBudgetState | undefined;
    if (params.scope === 'PERSONAL' && params.type === 'EXPENSE') {
      try {
        budgetAlert = this.budgetEngine.recordPersonalExpense(
          params.categoryId,
          params.amount,
          params.currency,
          this.fxService,
          params.remainingDaysInMonth ?? 13
        );
      } catch {
        // আনকনফিগারড ক্যাটাগরি হলে বাজেট আপডেট স্কিপ হবে
      }
    }

    return { transaction: { ...tx }, budgetAlert, duplicateDetected: false };
  }

  public getSummary(scope?: LedgerScope): {
    totalIncomeBdt: number;
    totalExpenseBdt: number;
    netBalanceBdt: number;
    count: number;
    latestTxnCode: string | null;
  } {
    const list = scope ? this.transactions.filter((t) => t.scope === scope) : this.transactions;
    let totalIncomeBdt = 0;
    let totalExpenseBdt = 0;
    for (const t of list) {
      if (t.type === 'INCOME') totalIncomeBdt += t.baseAmountBdt;
      else totalExpenseBdt += t.baseAmountBdt;
    }
    return {
      totalIncomeBdt: Math.round(totalIncomeBdt * 100) / 100,
      totalExpenseBdt: Math.round(totalExpenseBdt * 100) / 100,
      netBalanceBdt: Math.round((totalIncomeBdt - totalExpenseBdt) * 100) / 100,
      count: list.length,
      latestTxnCode: list.length > 0 ? list[list.length - 1].txnCode : null,
    };
  }

  public listAll(): LedgerTransaction[] {
    return this.transactions.map((t) => ({ ...t }));
  }

  public replaceAllTransactions(items: ReadonlyArray<LedgerTransaction>): void {
    this.transactions.length = 0;
    this.dailySeq.clear();
    this.sourceDedupe.clear();
    for (const tx of items) {
      this.transactions.push({ ...tx });
      const dateKey = tx.occurredAtIso.slice(0, 10).replace(/-/g, '');
      const seqMatch = tx.txnCode.match(/-(\d+)$/);
      const seqNum = seqMatch ? Number(seqMatch[1]) : 1;
      const prevMax = this.dailySeq.get(dateKey) ?? 0;
      if (seqNum > prevMax) this.dailySeq.set(dateKey, seqNum);
      if (tx.sourceRefId) {
        this.sourceDedupe.add(`${tx.source}:${tx.sourceRefId}`);
      }
    }
  }
}

// ----------------------------------------------------------------------------
// ২. ভল্ট সিকিউরিটি ও প্রাইভেসি মাস্কিং (VaultSecurityEngine)
// ----------------------------------------------------------------------------
export interface IntruderLogEntry {
  attemptNumber: number;
  capturedAtIso: string;
  cameraSource: 'FRONT_CAMERA_SILENT';
  evidenceTag: string;
}

export class VaultSecurityEngine {
  private pinHash: string;
  private failedAttempts = 0;
  private lockedOut = false;
  private privacyMasked = false;
  private readonly intruderLogs: IntruderLogEntry[] = [];

  constructor(initialPin = '2580') {
    this.pinHash = this.hashPin(initialPin);
  }

  private hashPin(pin: string): string {
    let h = 2166136261;
    for (let i = 0; i < pin.length; i++) {
      h ^= pin.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `pbkdf2_sim_${(h >>> 0).toString(16)}`;
  }

  public verifyPin(pin: string): {
    unlocked: boolean;
    intruderCaptured: boolean;
    failedAttempts: number;
  } {
    if (this.hashPin(pin) === this.pinHash) {
      this.failedAttempts = 0;
      this.lockedOut = false;
      return { unlocked: true, intruderCaptured: false, failedAttempts: 0 };
    }
    this.failedAttempts++;
    let intruderCaptured = false;
    if (this.failedAttempts >= 3) {
      this.lockedOut = true;
      intruderCaptured = true;
      this.intruderLogs.push({
        attemptNumber: this.failedAttempts,
        capturedAtIso: new Date().toISOString(),
        cameraSource: 'FRONT_CAMERA_SILENT',
        evidenceTag: `INTRUDER_${Date.now()}`,
      });
    }
    return {
      unlocked: false,
      intruderCaptured,
      failedAttempts: this.failedAttempts,
    };
  }

  public togglePrivacyMask(masked?: boolean): boolean {
    this.privacyMasked = masked ?? !this.privacyMasked;
    return this.privacyMasked;
  }

  public formatSensitiveAmount(amountBdt: number): string {
    if (this.privacyMasked) return '৳ ****.**';
    return `৳ ${amountBdt.toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  }

  public getIntruderLogs(): IntruderLogEntry[] {
    return [...this.intruderLogs];
  }

  public replaceIntruderLogs(logs: ReadonlyArray<IntruderLogEntry>): void {
    this.intruderLogs.length = 0;
    for (const entry of logs) {
      this.intruderLogs.push({ ...entry });
    }
  }
}

// ----------------------------------------------------------------------------
// ৩. এআই ভয়েস ও টেক্সট কমান্ড ইঞ্জিন (AiVoiceCommandEngine)
// ----------------------------------------------------------------------------
export class AiVoiceCommandEngine {
  private readonly bnDigits: Record<string, string> = {
    '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4',
    '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9',
  };

  public normalizeBanglaNumbers(text: string): string {
    return text.replace(/[০-৯]/g, (d) => this.bnDigits[d] ?? d);
  }

  public parseAndExecute(
    commandText: string,
    ledger: CoreLedgerRepository,
    occurredAtIso = '2026-12-18T10:00:00+06:00'
  ) {
    const normalized = this.normalizeBanglaNumbers(commandText);
    const amountMatch = normalized.match(/(\d+(?:\.\d{1,2})?)/);
    if (!amountMatch) {
      throw new Error('ভয়েস কমান্ডে কোনো টাকার পরিমাণ পাওয়া যায়নি।');
    }
    const amount = Number(amountMatch[1]);
    const isShopSale = /(দোকান|বিক্রি|বিক্রয়|shop|sale)/i.test(normalized);
    const isIncome = isShopSale || /(বেতন|আয়|পেয়েছি|জমা|income|salary)/i.test(normalized);

    const scope: LedgerScope = isShopSale ? 'SHOP' : 'PERSONAL';
    const type: TxnType = isIncome ? 'INCOME' : 'EXPENSE';
    const categoryId = isShopSale
      ? 'shop_inventory'
      : isIncome
      ? 'salary'
      : /(খাবার|নাস্তা|লাঞ্চ|ডিনার|চা|food)/i.test(normalized)
      ? 'food'
      : /(ভাড়া|রিকশা|বাস|উবার|transport)/i.test(normalized)
      ? 'transport'
      : 'general';

    return ledger.recordTransaction({
      scope,
      type,
      categoryId,
      title: commandText.trim(),
      amount,
      currency: 'BDT',
      occurredAtIso,
      source: 'VOICE_AI',
    });
  }
}

// ----------------------------------------------------------------------------
// ৪. অল-ইন-ওয়ান সুপার ভল্ট সিস্টেম অর্কেস্ট্রেটর (SuperVaultOrchestrator)
// ----------------------------------------------------------------------------
export class SuperVaultOrchestrator {
  public readonly fx = new MultiCurrencyExchangeService();
  public readonly ocr = new ReceiptOcrEngine();
  public readonly budget = new BudgetThresholdEngine();
  public readonly shop = new ShopInventoryEngine();
  public readonly ledger = new CoreLedgerRepository(this.fx, this.budget);
  public readonly bankSync = new BankCardSyncEngine(this.fx);
  public readonly email = new InAppEmailService();
  public readonly security = new VaultSecurityEngine();
  public readonly aiVoice = new AiVoiceCommandEngine();
  public readonly cloudBackup = new EncryptedCloudBackupService();

  public async syncBankIntoLedger(accountId: string, sinceIso?: string): Promise<{
    batch: BankSyncBatchResult;
    ledgerEntriesCreated: number;
    budgetAlerts: CategoryBudgetState[];
  }> {
    const batch = await this.bankSync.syncAccount(accountId, sinceIso);
    let ledgerEntriesCreated = 0;
    const budgetAlerts: CategoryBudgetState[] = [];

    for (const item of batch.importedTransactions) {
      const res = this.ledger.recordTransaction({
        txnCode: item.txnCode,
        scope: item.ledgerScope,
        type: item.txnType,
        categoryId: item.suggestedCategoryId,
        title: `[${item.providerId}] ${item.title}`,
        amount: item.originalAmount,
        currency: item.currency,
        occurredAtIso: item.occurredAt,
        source: 'BANK_SYNC',
        sourceRefId: `${item.providerId}:${item.externalTxnId}`,
      });
      if (!res.duplicateDetected) {
        ledgerEntriesCreated++;
        if (res.budgetAlert && res.budgetAlert.severity !== 'SAFE') {
          budgetAlerts.push(res.budgetAlert);
        }
      }
    }

    return { batch, ledgerEntriesCreated, budgetAlerts };
  }

  public ingestAndSyncEmailToLedger(
    rawEmail: Omit<InAppEmailMessage, 'financialMeta'>,
    occurredAtIso = '2026-12-18T11:30:00+06:00'
  ) {
    const msg = this.email.ingestIncomingMessage(rawEmail);
    if (!msg.financialMeta?.isFinancialDocument || !msg.financialMeta.detectedAmount) {
      return { message: msg, ledgerResult: null };
    }
    const txnCode = this.ledger.generateUniqueCode(occurredAtIso);
    const draft = this.email.convertEmailToLedgerDraft(msg.messageId, txnCode);
    const ledgerResult = this.ledger.recordTransaction({
      txnCode: draft.txnCode,
      scope: draft.ledgerScope,
      type: 'EXPENSE',
      categoryId: draft.categoryId,
      title: draft.title,
      amount: draft.amount,
      currency: draft.currency,
      occurredAtIso,
      source: 'EMAIL_PARSER',
      sourceRefId: draft.sourceEmailId,
    });
    return { message: msg, draft, ledgerResult };
  }

  public createSnapshotPayload(deviceId = 'android_pixel_primary'): VaultSnapshotPayload {
    return {
      schemaVersion: '2.0',
      appId: 'SUPER_VAULT_TRACKER',
      exportedAtIso: new Date().toISOString(),
      deviceId,
      exchangeSnapshot: this.fx.getSnapshot(),
      ledgerTransactions: this.ledger.listAll(),
      budgets: this.budget.exportBudgets(),
      shopProducts: this.shop.listAllProducts(),
      linkedAccounts: this.bankSync.listLinkedAccounts(),
      emailMessages: this.email.listMessages(),
      intruderLogs: this.security.getIntruderLogs(),
    };
  }

  public async backupToEncryptedCloud(params: {
    passphrase: string;
    deviceId?: string;
    provider?: CloudBackupProvider;
  }): Promise<{
    envelope: EncryptedBackupEnvelope;
    remoteId: string;
    uploadedAtIso: string;
  }> {
    const snapshot = this.createSnapshotPayload(params.deviceId ?? 'android_pixel_primary');
    return this.cloudBackup.createEncryptedBackup({
      passphrase: params.passphrase,
      deviceId: snapshot.deviceId,
      provider: params.provider,
      snapshot,
    });
  }

  public async restoreFromEncryptedCloud(params: {
    backupId: string;
    passphrase: string;
    provider?: CloudBackupProvider;
  }): Promise<RestoreVerificationReport> {
    const { snapshot } = await this.cloudBackup.downloadAndDecryptBackup({
      backupId: params.backupId,
      passphrase: params.passphrase,
      provider: params.provider,
    });

    this.fx.restoreSnapshot(snapshot.exchangeSnapshot);
    this.budget.replaceBudgets(snapshot.budgets);
    this.ledger.replaceAllTransactions(snapshot.ledgerTransactions);
    this.shop.replaceAllProducts(snapshot.shopProducts);
    this.security.replaceIntruderLogs(snapshot.intruderLogs);

    return {
      backupId: params.backupId,
      restoredAtIso: new Date().toISOString(),
      integrityVerified: true,
      decryptedSuccessfully: true,
      restoredCounts: {
        transactions: snapshot.ledgerTransactions.length,
        budgets: snapshot.budgets.length,
        shopProducts: snapshot.shopProducts.length,
        linkedAccounts: snapshot.linkedAccounts.length,
        emails: snapshot.emailMessages.length,
      },
      ledgerSummaryAfterRestore: this.ledger.getSummary(),
    };
  }
}

export { UnifiedLocalBankAdapter, OpenBankingCardAdapter };

