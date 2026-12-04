//! Raw bytes never follow a symlink out of the folder (they reach rendered
//! pages, including HTML previews that run scripts). Unix only: creating
//! symlinks on Windows needs Developer Mode or admin rights.
#![cfg(unix)]

use debutuuru_core::files::Folder;
use std::os::unix::fs::symlink;

#[test]
fn read_bytes_refuses_symlinks() {
    let base = std::env::temp_dir().join(format!("debutuuru-symlinks-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let root = base.join("folder");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(base.join("secret.txt"), "outside").unwrap();
    std::fs::write(root.join("plain.txt"), "inside").unwrap();
    symlink(base.join("secret.txt"), root.join("link.txt")).unwrap();
    symlink("plain.txt", root.join("near.txt")).unwrap();

    let f = Folder::new(&root);
    assert_eq!(f.read_bytes("plain.txt").unwrap().size, 6);
    let err = f.read_bytes("link.txt").unwrap_err().to_string();
    assert!(err.contains("symbolic link"), "{err}");
    // Even a link that stays inside is refused: what it reads can change.
    assert!(f.read_bytes("near.txt").is_err());

    let _ = std::fs::remove_dir_all(&base);
}
