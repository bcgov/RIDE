import { index, layout, route } from "@react-router/dev/routes";

export default [
  layout("./layout.jsx", [
    index("home/home.jsx"),
    route("events", "./events/layout.jsx", [
      index("./events/home.jsx"),
      route("test", "./events/test.jsx"),
    ]),
    route("users", "./users/layout.jsx", [
      index("./users/home.jsx"),
      route("test", "./users/test.jsx"),
    ]),
    route("segments", "./segments/layout.jsx", [
      index("./segments/home.jsx"),
      route("test", "./segments/test.jsx"),
    ]),
    route("chainups", "./chainups/layout.jsx", [
      index("./chainups/home.jsx"),
    ]),
    route("mapsetup", "./mapsetup/home.jsx"),
    route("cameras", "./cameras/layout.jsx", [
      index("./cameras/home.jsx"),

      route("new", "./cameras/CameraDetails.jsx", {
        id: "cameras/new",
      }),

      route("settings", "./cameras/CameraSettings.jsx", {
        id: "cameras/settings",
      }),

      route(":id", "./cameras/CameraDetails.jsx", {
        id: "cameras/details",
      }),
    ]),
    route("notifications", "./notifications/home.jsx"),
  ]),
];
