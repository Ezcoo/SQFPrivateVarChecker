import * as vscode from 'vscode';
import { CheckerConfig, CONFIG_SECTION, readConfig } from './config';
import { isFunctionConfigFile, isSqfDocument, SqfDiagnostics } from './diagnostics';
import { MissionRoots } from './missions';
import { CallSiteMark } from './callSiteMarks';
import { AddPrivateQuickFix } from './quickFix';

const DEBOUNCE_MS = 300;
/** Candidates for `description.ext`, `config.cpp` and `CfgFunctions.hpp`; filtered by `isFunctionConfigFile`. */
const FUNCTION_CONFIG_GLOB = '**/*.{ext,cpp,hpp,EXT,CPP,HPP}';
/** Files a function config may `#include`, watched so that editing one re-reads the configs that include it. */
const CONFIG_INCLUDE_GLOB = '**/*.{ext,cpp,hpp,h,hh,inc,EXT,CPP,HPP,H,HH,INC}';
/** Candidates for `description.ext` and `mission.sqm`, which mark a mission folder; filtered by `MissionRoots.isMarker`. */
const MISSION_MARKER_GLOB = '**/*.{ext,sqm,EXT,SQM}';

/** What `activate` returns, for the integration tests to look at what is shown. */
export interface SqfCheckerApi {
	callSiteMarks(uri: vscode.Uri): readonly CallSiteMark[];
}

export function activate(context: vscode.ExtensionContext): SqfCheckerApi {
	let selectedScanMode: CheckerConfig['scanMode'] | undefined;
	const getConfig = (scope?: vscode.ConfigurationScope) => {
		const config = readConfig(scope);
		return { ...config, scanMode: selectedScanMode ?? config.scanMode };
	};
	const diagnostics = new SqfDiagnostics(getConfig);
	const output = vscode.window.createOutputChannel('SQF Private Variable Checker');
	context.subscriptions.push(diagnostics, output);

	const pendingChecks = new Map<string, NodeJS.Timeout>();
	const scheduleCheck = (document: vscode.TextDocument) => {
		const key = document.uri.toString();
		const existing = pendingChecks.get(key);
		if (existing) {
			clearTimeout(existing);
		}
		pendingChecks.set(
			key,
			setTimeout(() => {
				pendingChecks.delete(key);
				diagnostics.refreshDocument(document);
			}, DEBOUNCE_MS)
		);
	};

	const refreshAllOpenDocuments = () => {
		for (const document of vscode.workspace.textDocuments) {
			if (isSqfDocument(document)) {
				diagnostics.refreshDocument(document);
			}
		}
	};

	context.subscriptions.push(
		vscode.workspace.onDidOpenTextDocument(document => diagnostics.refreshDocument(document)),
		vscode.workspace.onDidSaveTextDocument(document => diagnostics.refreshDocument(document)),
		vscode.workspace.onDidCloseTextDocument(document => {
			if (isSqfDocument(document) && document.uri.scheme === 'untitled') {
				diagnostics.delete(document.uri);
			}
		}),
		vscode.workspace.onDidChangeTextDocument(event => {
			if (isSqfDocument(event.document) && getConfig(event.document.uri).checkOnType) {
				scheduleCheck(event.document);
			}
		}),
		vscode.workspace.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration(CONFIG_SECTION)) {
				if (event.affectsConfiguration(`${CONFIG_SECTION}.scanMode`)) {
					selectedScanMode = undefined;
				}
				diagnostics.clear();
				refreshAllOpenDocuments();
				void indexWorkspaceQuietly(diagnostics, getConfig());
			}
		})
	);

	// The cross-file duplicate-name check needs every file's local variable names,
	// not just the ones currently open, so keep files that are only touched on disk
	// (created, edited outside VS Code, or already present at startup) in the index too.
	const watcher = vscode.workspace.createFileSystemWatcher('**/*.sqf');
	const refreshIndexedFile = (uri: vscode.Uri) => {
		const config = getConfig(uri);
		if (config.scanMode === 'deep') {
			void diagnostics.refreshFile(uri, config);
		}
	};
	context.subscriptions.push(
		watcher,
		watcher.onDidCreate(refreshIndexedFile),
		watcher.onDidChange(uri => {
			// Open documents are already re-checked by onDidChangeTextDocument/onDidSaveTextDocument.
			if (!vscode.workspace.textDocuments.some(document => document.uri.toString() === uri.toString())) {
				refreshIndexedFile(uri);
			}
		}),
		watcher.onDidDelete(uri => diagnostics.delete(uri))
	);

	// Functions declared in CfgFunctions, for following `call` chains across files.
	const configWatcher = vscode.workspace.createFileSystemWatcher(CONFIG_INCLUDE_GLOB);
	const refreshConfig = (uri: vscode.Uri) => {
		const signal = diagnostics.resetSignal;
		diagnostics.refreshFunctionConfig(uri).catch(() => {
			if (!signal.aborted) {
				diagnostics.deleteFunctionConfig(uri);
			}
		});
	};
	// A config itself, or a file some config includes.
	const refreshConfigs = (uri: vscode.Uri) => {
		if (getConfig().scanMode === 'shallow') {
			return;
		}
		if (isFunctionConfigFile(uri)) {
			refreshConfig(uri);
		}
		diagnostics.functionConfigsIncluding(uri).forEach(refreshConfig);
	};
	context.subscriptions.push(
		configWatcher,
		configWatcher.onDidCreate(refreshConfigs),
		configWatcher.onDidChange(refreshConfigs),
		configWatcher.onDidDelete(uri => {
			diagnostics.functionConfigsIncluding(uri).forEach(refreshConfig);
			diagnostics.deleteFunctionConfig(uri);
		})
	);

	// Mission folders, so that several missions in one workspace are kept apart.
	const missionWatcher = vscode.workspace.createFileSystemWatcher(MISSION_MARKER_GLOB, false, true, false);
	const updateMission = (uri: vscode.Uri, exists: boolean) => {
		if (getConfig().scanMode === 'deep') {
			diagnostics.setMissionMarker(uri, exists);
		}
	};
	context.subscriptions.push(
		missionWatcher,
		missionWatcher.onDidCreate(uri => updateMission(uri, true)),
		missionWatcher.onDidDelete(uri => updateMission(uri, false))
	);

	context.subscriptions.push(
		vscode.languages.registerCodeActionsProvider(
			[{ language: 'sqf' }, { pattern: '**/*.sqf' }],
			new AddPrivateQuickFix(),
			{ providedCodeActionKinds: AddPrivateQuickFix.providedCodeActionKinds }
		)
	);

	const scanWorkspace = async (mode?: CheckerConfig['scanMode']) => {
		if (!vscode.workspace.workspaceFolders?.length) {
			vscode.window.showInformationMessage('Open a folder or workspace to scan for .sqf files.');
			return;
		}
		const config = getConfig();
		if (!config.enable) {
			vscode.window.showWarningMessage(`${CONFIG_SECTION}.enable is false, so no files were checked.`);
			return;
		}

		selectedScanMode = mode ?? selectedScanMode;
		await checkWorkspace(diagnostics, output, { ...config, scanMode: mode ?? config.scanMode });
	};

	context.subscriptions.push(
		vscode.commands.registerCommand('sqf-private-variable-checker.checkWorkspace', () => scanWorkspace()),
		vscode.commands.registerCommand('sqf-private-variable-checker.checkWorkspaceDeep', () => scanWorkspace('deep')),
		vscode.commands.registerCommand('sqf-private-variable-checker.checkWorkspaceShallow', () => scanWorkspace('shallow')),
		vscode.commands.registerCommand('sqf-private-variable-checker.checkFile', () => {
			const editor = vscode.window.activeTextEditor;
			if (!editor || !isSqfDocument(editor.document)) {
				vscode.window.showInformationMessage('The active editor is not an .sqf file.');
				return;
			}
			diagnostics.refreshDocument(editor.document);
			diagnostics.flushScopeLeaks();
			const count = diagnostics.shownCount(editor.document.uri);
			vscode.window.showInformationMessage(
				count === 0
					? 'No non-private local variables found in this file.'
					: `Found ${count} non-private local variable${count === 1 ? '' : 's'} in this file.`
			);
		}),
		vscode.commands.registerCommand('sqf-private-variable-checker.clear', () => diagnostics.clear())
	);

	refreshAllOpenDocuments();
	void indexWorkspaceQuietly(diagnostics, getConfig());
	// After the configuration listener above, so a reset re-checks everything.
	void resetMinimumSeverityOnce(context);

	return { callSiteMarks: uri => diagnostics.callSiteMarks(uri) };
}

/** Bump the suffix to run the reset again in some future release. */
const MINIMUM_SEVERITY_RESET_KEY = 'minimumSeverityReset.v1';
const MINIMUM_SEVERITY_DEFAULT = 'information';

/**
 * One-time migration: `minimumSeverity` now defaults to `information`, and every check
 * defaults to at least that, so an older explicit value (e.g. `warning`) would hide
 * them. Removes an explicit value other than `information` from the user settings,
 * once per install, so the default applies. Workspace and folder settings are project
 * files, possibly under version control, so they are left alone; so are later changes,
 * since the reset is remembered.
 */
export async function resetMinimumSeverityOnce(context: vscode.ExtensionContext): Promise<void> {
	if (context.globalState.get(MINIMUM_SEVERITY_RESET_KEY)) {
		return;
	}
	await context.globalState.update(MINIMUM_SEVERITY_RESET_KEY, true);

	const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
	const previous = config.inspect<string>('minimumSeverity')?.globalValue;
	if (previous === undefined || previous === MINIMUM_SEVERITY_DEFAULT) {
		return;
	}
	try {
		await config.update('minimumSeverity', undefined, vscode.ConfigurationTarget.Global);
	} catch {
		return; // Settings that cannot be written are left as they are.
	}
	vscode.window.showInformationMessage(
		`SQF Private Variable Checker: ${CONFIG_SECTION}.minimumSeverity was reset from '${previous}' to its ` +
			`new default '${MINIMUM_SEVERITY_DEFAULT}' in your user settings, so no checks are hidden.`
	);
}

/**
 * Finds every mission folder in the workspace. Done before any file is checked, so the
 * first pass already keeps missions apart.
 */
async function indexMissions(diagnostics: SqfDiagnostics, exclude: string | null): Promise<void> {
	const signal = diagnostics.resetSignal;
	const files = await vscode.workspace.findFiles(MISSION_MARKER_GLOB, exclude ?? undefined);
	if (signal.aborted) {
		return;
	}
	for (const uri of files.filter(uri => MissionRoots.isMarker(uri.path))) {
		diagnostics.setMissionMarker(uri, true);
	}
}

/** Reads every `description.ext`, `config.cpp` and `CfgFunctions.hpp` in the workspace. */
async function indexFunctionConfigs(diagnostics: SqfDiagnostics, exclude: string | null): Promise<void> {
	const signal = diagnostics.resetSignal;
	const files = await vscode.workspace.findFiles(FUNCTION_CONFIG_GLOB, exclude ?? undefined);
	for (const uri of files.filter(isFunctionConfigFile)) {
		if (signal.aborted) {
			return;
		}
		try {
			await diagnostics.refreshFunctionConfig(uri);
		} catch {
			// An unreadable config only means fewer functions can be followed.
		}
	}
}

/**
 * Scans every matching file in the background so the cross-file duplicate-name check
 * (`flagDuplicateLocalNames`) has something to compare against from the start, rather
 * than only ever seeing files the user happens to open. Silent by design: unlike
 * the workspace scan commands, this is not a user-initiated action.
 */
async function indexWorkspaceQuietly(diagnostics: SqfDiagnostics, config: CheckerConfig): Promise<void> {
	if (!vscode.workspace.workspaceFolders?.length) {
		return;
	}

	if (!config.enable || config.scanMode === 'shallow' || (!config.flagDuplicateLocalNames && !config.detectScopeLeaks)) {
		return;
	}

	const signal = diagnostics.resetSignal;
	let files: vscode.Uri[];
	try {
		await indexMissions(diagnostics, config.exclude);
		if (signal.aborted) {
			return;
		}
		await indexFunctionConfigs(diagnostics, config.exclude);
		if (signal.aborted) {
			return;
		}
		files = await vscode.workspace.findFiles(config.include, config.exclude ?? undefined);
	} catch {
		return;
	}

	diagnostics.hold();
	try {
		for (const uri of files) {
			if (signal.aborted) {
				return;
			}
			try {
				await diagnostics.refreshFile(uri, config);
			} catch {
				// Best-effort background indexing; one unreadable file should not stop the rest.
			}
		}
		if (!signal.aborted) {
			diagnostics.flushScopeLeaks();
		}
	} finally {
		diagnostics.release();
	}
}

async function checkWorkspace(
	diagnostics: SqfDiagnostics,
	output: vscode.OutputChannel,
	config: CheckerConfig
): Promise<void> {
	const mode = config.scanMode === 'deep' ? 'Deep' : 'Shallow';
	await vscode.window.withProgress(
		{
			location: vscode.ProgressLocation.Notification,
			title: `${mode} scan for non-private local variables`,
			cancellable: true
		},
		async (progress, token) => {
			diagnostics.clear();
			const signal = diagnostics.resetSignal;

			const files = await vscode.workspace.findFiles(config.include, config.exclude ?? undefined);
			if (signal.aborted) {
				return;
			}
			if (files.length === 0) {
				vscode.window.showInformationMessage(`No files matched '${config.include}'.`);
				return;
			}

			output.clear();
			output.appendLine(`${mode} scan of ${files.length} file(s) matching '${config.include}'...`);

			let issueCount = 0;
			let fileCount = 0;
			let checked = 0;

			if (config.scanMode === 'deep') {
				await indexMissions(diagnostics, config.exclude);
				if (signal.aborted) {
					return;
				}
				await indexFunctionConfigs(diagnostics, config.exclude);
			}

			const scanned: vscode.Uri[] = [];
			diagnostics.hold();
			try {
				for (const uri of files) {
					if (signal.aborted) {
						return;
					}
					if (token.isCancellationRequested) {
						break;
					}

					try {
						await diagnostics.refreshFile(uri, config);
						scanned.push(uri);
					} catch (error) {
						output.appendLine(`  ! ${vscode.workspace.asRelativePath(uri)}: ${describe(error)}`);
					}

					checked++;
					progress.report({
						increment: 100 / files.length,
						message: `${checked}/${files.length}`
					});
				}

				if (signal.aborted) {
					return;
				}
				// Scope leaks follow calls between files, so they are only complete once every file is in.
				if (config.scanMode === 'deep') {
					diagnostics.flushScopeLeaks();
				}
			} finally {
				diagnostics.release();
			}

			for (const uri of scanned) {
				const found = diagnostics.shownCount(uri);
				if (found > 0) {
					issueCount += found;
					fileCount++;
					output.appendLine(
						`  ${vscode.workspace.asRelativePath(uri)}: ${found} non-private local variable${
							found === 1 ? '' : 's'
						}`
					);
				}
			}

			const summary =
				issueCount === 0
					? `Checked ${checked} .sqf file(s): no non-private local variables found.`
					: `Checked ${checked} .sqf file(s): ${issueCount} non-private local variable(s) in ${fileCount} file(s).`;

			output.appendLine(summary);

			if (issueCount === 0) {
				vscode.window.showInformationMessage(summary);
				return;
			}

			const choice = await vscode.window.showWarningMessage(summary, 'Show Problems', 'Show Details');
			if (choice === 'Show Problems') {
				await vscode.commands.executeCommand('workbench.actions.view.problems');
			} else if (choice === 'Show Details') {
				output.show(true);
			}
		}
	);
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function deactivate() {}
