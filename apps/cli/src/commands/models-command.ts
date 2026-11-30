import { getAllProviders, getProviderCollectionSync } from "@cline/llms";
import type { Command } from "commander";

/**
 * `cline models [provider]`: the ids to pass to -P and -m. Without a
 * provider it lists every provider with its models; `web` lists only the
 * browser-driven ones.
 */
export function registerModelsCommand(
	program: Command,
	writeln: (text?: string) => void,
	setExitCode: (code: number) => void,
): void {
	program
		.command("models [provider]")
		.description(
			"List provider ids (-P) and their model ids (-m); 'web' lists the browser providers",
		)
		.action(async (filter?: string) => {
			const want = filter?.trim().toLowerCase();
			const providers = (await getAllProviders())
				.filter((p) =>
					!want
						? true
						: want === "web"
							? p.id.endsWith("-web") || p.id.includes("-web-")
							: p.id.toLowerCase().includes(want),
				)
				.sort((a, b) => a.id.localeCompare(b.id));
			if (providers.length === 0) {
				writeln(`No provider matches "${filter}".`);
				setExitCode(1);
				return;
			}
			for (const p of providers) {
				const models = Object.keys(
					getProviderCollectionSync(p.id)?.models ?? {},
				);
				const shown =
					models.length > 12
						? `${models.slice(0, 12).join(", ")} … (+${models.length - 12})`
						: models.join(", ");
				writeln(
					`${p.id}  (default -m ${p.defaultModelId})${shown ? `\n    ${shown}` : ""}`,
				);
			}
			writeln("\nUse: cline -P <provider> -m <model>");
			setExitCode(0);
		});
}
