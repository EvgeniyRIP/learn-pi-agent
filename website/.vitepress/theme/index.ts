import DefaultTheme from "vitepress/theme";
import HomePage from "../../components/HomePage.vue";
import Layout from "./Layout.vue";
import "./style.css";

/** Terminal/engineering-style theme: based on the default VitePress theme, overriding colors, fonts and some layout (see style.css). */
export default {
  ...DefaultTheme,
  Layout,
  enhanceApp({ app }) {
    app.component("HomePage", HomePage);
  },
};
