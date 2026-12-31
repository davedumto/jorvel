// Vite reads a file as text when its import ends in ?raw. Used by tests only.
declare module '*?raw' {
	const text: string;
	export default text;
}
