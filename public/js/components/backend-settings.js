/**
 * Backend choice and the agy account, models and quota. The pages show what
 * belongs to the active backend.
 */
const REFRESH_MS = 60000;
const LEVELS = ['low', 'medium', 'high', 'xhigh'];

document.addEventListener('alpine:init', () => {
    Alpine.store('backend', {
        name: 'cloudcode',
        agy: null,
        models: [], // agy models without their thinking level
        modelIds: [], // agy models as /model takes them
        defaultModel: null, // The model that answers Claude names now
        missingModel: null, // The chosen default, when the account no longer offers it
        quota: { groups: [], fetchedAt: null, signedOut: false, error: null, loading: false },
        checking: false,
        switching: false,
        login: { url: '', code: '', busy: false },

        // Translation key describing the sign-in
        get signInKey() {
            if (!this.agy?.installed) return 'agyNotInstalled';
            if (this.agy.signedIn) return 'agySignedIn';
            return this.agy.signedIn === false ? 'agyNotSignedIn' : 'agySignInUnknown';
        },

        init() {
            // The global store, which holds the password, is set up first.
            queueMicrotask(() => this.load());
            // `acc backend` can switch while the page is open.
            setInterval(() => {
                if (document.visibilityState === 'visible') this.refresh();
            }, REFRESH_MS);
        },

        async refresh() {
            const before = this.name;
            await this.load();
            if (this.name !== before) this.reloadData();
            else if (this.name === 'agy' && Alpine.store('global').activeTab !== 'logs') this.loadQuota();
        },

        // The other pages' data belongs to a backend.
        reloadData() {
            Alpine.store('data').fetchData();
            // The dashboard compares the Claude settings with the presets again.
            window.dispatchEvent(new CustomEvent('backend-changed'));
        },

        /** Load what an agy page shows: account, models and quota. */
        showAgy() {
            // Pages call this from x-effect, which would run again whenever
            // anything read here changed, and these loads change what they read.
            queueMicrotask(() => {
                if (!this.agy) this.checkAgy();
                else this.loadModels();
                this.loadQuota();
            });
        },

        async loadQuota() {
            if (this.quota.loading) return;
            this.quota.loading = true;
            try {
                const { groups, fetchedAt, signedOut } = await this.call('/api/agy/quota');
                Object.assign(this.quota, { groups, fetchedAt, signedOut: Boolean(signedOut), error: null });
            } catch (error) {
                // Keep the numbers last shown.
                this.quota.error = error.message;
            }
            this.quota.loading = false;
        },

        /** The ids /model takes for a model, one per thinking level. */
        idsOf(model) {
            const level = id => (id === model ? -1 : LEVELS.indexOf(id.slice(model.length + 1)));
            return this.modelIds
                .filter(id => id === model || (model.startsWith('gemini-') && level(id) >= 0 && id.startsWith(`${model}-`)))
                .sort((a, b) => level(a) - level(b));
        },

        percent(window_) {
            return Math.round(window_.remainingFraction * 100);
        },

        barClass(window_) {
            if (window_.remainingFraction > 0.5) return 'bg-neon-green/80';
            return window_.remainingFraction > 0.1 ? 'bg-neon-yellow/80' : 'bg-neon-red/70';
        },

        windowLabel(window_) {
            const global = Alpine.store('global');
            const key = { weekly: 'limitWeekly', '5h': 'limitFiveHour' }[window_.window];
            return key ? global.t(key) : window_.window;
        },

        resetLabel(window_) {
            if (!window_.resetTime) return '';
            const global = Alpine.store('global');
            const hours = Math.floor((new Date(window_.resetTime) - Date.now()) / 3600000);
            const time = hours >= 24
                ? `${Math.floor(hours / 24)}${global.t('timeD')} ${hours % 24}${global.t('timeH')}`
                : window.utils.formatTimeUntil(window_.resetTime);
            return global.t('agyQuotaResets', { time });
        },

        async call(url, body) {
            const global = Alpine.store('global');
            const options = body === undefined ? {} : {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body)
            };
            const { response, newPassword } = await window.utils.request(url, options, global.webuiPassword);
            if (newPassword) global.webuiPassword = newPassword;
            const data = await response.json();
            if (data.status !== 'ok') throw new Error(data.error || response.statusText);
            return data;
        },

        // Run an action and show its error as a toast.
        async attempt(action, failureKey) {
            try {
                await action();
                return true;
            } catch (error) {
                const global = Alpine.store('global');
                global.showToast(`${global.t(failureKey)}: ${error.message}`, 'error');
                return false;
            }
        },

        load() {
            return this.attempt(async () => {
                this.name = (await this.call('/api/backend')).backend;
                if (this.name === 'agy' && !this.modelIds.length) await this.loadModels();
            }, 'backendLoadFailed');
        },

        // agy lists each model once per thinking level. Signed out, it lists none.
        async loadModels() {
            let choice = { models: [], values: [], defaultModel: null, missingModel: null };
            try {
                choice = await this.call('/api/agy/models');
            } catch (error) {
                window.UILogger?.debug('agy models are not available', error.message);
            }
            this.modelIds = choice.models.map(model => model.id);
            this.models = choice.values;
            this.defaultModel = choice.defaultModel;
            this.missingModel = choice.missingModel;
        },

        // Checking the sign-in starts agy, so it takes a few seconds.
        async checkAgy(refresh = false) {
            if (this.checking) return;
            this.checking = true;
            await this.attempt(async () => {
                this.agy = (await this.call(`/api/agy/status?refresh=${refresh}`)).agy;
                if (this.agy.signedIn) await this.loadModels();
            }, 'backendLoadFailed');
            this.checking = false;
        },

        async switchTo(name) {
            if (name === this.name || this.switching) return;
            this.switching = true;
            await this.attempt(async () => {
                this.name = (await this.call('/api/backend', { backend: name })).backend;
                const global = Alpine.store('global');
                // The model settings tab configures the account pool.
                if (this.name === 'agy' && global.settingsTab === 'models') global.settingsTab = 'server';
                global.showToast(global.t('backendSwitched'), 'success');
            }, 'backendSwitchFailed');
            this.switching = false;
            this.reloadData();
            if (this.name === 'agy') {
                await this.loadModels();
                this.showAgy();
            }
        },

        saveSetting(key, value) {
            return this.attempt(async () => {
                const { agy } = await this.call('/api/agy/settings', { [key]: value });
                Object.assign(this.agy, agy);
                await this.loadModels();
                const global = Alpine.store('global');
                global.showToast(global.t('agySettingSaved'), 'success');
            }, 'backendSwitchFailed');
        },

        async startLogin() {
            this.login = { url: '', code: '', busy: true };
            await this.attempt(async () => {
                this.login.url = (await this.call('/api/agy/login', {})).url;
            }, 'agyLoginFailed');
            this.login.busy = false;
        },

        async finishLogin() {
            if (!this.login.code.trim() || this.login.busy) return;
            this.login.busy = true;
            const signedIn = await this.attempt(async () => {
                await this.call('/api/agy/login/complete', { code: this.login.code.trim() });
            }, 'agyLoginFailed');
            // agy accepts one code per link.
            this.login = { url: '', code: '', busy: false };
            if (signedIn) {
                const global = Alpine.store('global');
                global.showToast(global.t('agySignedInToast'), 'success');
                await this.checkAgy(true);
                await this.loadQuota();
            }
        },

        async cancelLogin() {
            this.login = { url: '', code: '', busy: false };
            await this.attempt(() => this.call('/api/agy/login/cancel', {}), 'agyLoginFailed');
        },

        async logout() {
            const global = Alpine.store('global');
            if (!confirm(global.t('agySignOutConfirm'))) return;
            await this.attempt(() => this.call('/api/agy/logout', {}), 'agyLogoutFailed');
            await this.loadModels();
            await this.checkAgy(true);
            await this.loadQuota();
        }
    });
});
