// Stands in for @huggingface/transformers in a build without it (vite.config.js):
// importing it fails, so in-browser depth stays off.
throw new Error("@huggingface/transformers is not installed in this build");
