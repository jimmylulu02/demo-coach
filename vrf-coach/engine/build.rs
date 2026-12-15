use std::{env, fs, path::PathBuf};

fn main() {
    // Bundled DuckDB calls the Windows Restart Manager; nothing else links it for the standalone crate.
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rustc-link-lib=rstrtmgr");
    }
    let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../pipeline");
    let mut generated = String::new();
    for (name, dir, extension) in [("SQL", "sql", "sql"), ("CSV", "ref", "csv")] {
        let directory = root.join(dir);
        println!("cargo:rerun-if-changed={}", directory.display());
        let mut paths: Vec<_> = fs::read_dir(directory)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.extension().and_then(|s| s.to_str()) == Some(extension))
            .collect();
        paths.sort();
        generated.push_str(&format!("pub const {name}: &[(&str, &str)] = &[\n"));
        for path in paths {
            let path = path.canonicalize().unwrap();
            generated.push_str(&format!(
                "({:?}, include_str!({:?})),\n",
                path.file_name().unwrap().to_str().unwrap(),
                path
            ));
        }
        generated.push_str("];\n");
    }
    let ranking = root.join("multi/ranking.sql").canonicalize().unwrap();
    println!("cargo:rerun-if-changed={}", ranking.display());
    generated.push_str(&format!(
        "pub const RANKING: &str = include_str!({ranking:?});\n"
    ));
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("embedded.rs"),
        generated,
    )
    .unwrap();
}
