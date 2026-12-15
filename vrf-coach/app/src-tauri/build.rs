fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        use std::{path::PathBuf, process::Command};
        println!("cargo:rerun-if-changed=src/report_pdf.m");
        let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
        let object = out.join("report_pdf.o");
        let flags = ["-fobjc-arc", "-fblocks", "-mmacosx-version-min=11.0"];
        assert!(Command::new("clang")
            .args(flags)
            .args(["-c", "src/report_pdf.m", "-o"])
            .arg(&object)
            .status()
            .unwrap()
            .success());
        assert!(Command::new("ar")
            .arg("crus")
            .arg(out.join("libdc_report_pdf.a"))
            .arg(object)
            .status()
            .unwrap()
            .success());
        println!("cargo:rustc-link-search=native={}", out.display());
        println!("cargo:rustc-link-lib=static=dc_report_pdf");
        for framework in ["AppKit", "WebKit", "Foundation", "CoreGraphics"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
        let cli = out.join("dc-pdf-test");
        assert!(Command::new("clang")
            .args(flags)
            .args([
                "-DDC_PDF_CLI",
                "src/report_pdf.m",
                "-framework",
                "AppKit",
                "-framework",
                "WebKit",
                "-framework",
                "CoreGraphics",
                "-o"
            ])
            .arg(&cli)
            .status()
            .unwrap()
            .success());
        println!("cargo:rustc-env=DC_PDF_TEST_BIN={}", cli.display());
    }
    tauri_build::build()
}
