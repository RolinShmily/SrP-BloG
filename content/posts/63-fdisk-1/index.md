---
title: 给Linux系统挂载一块新的SATA硬盘 | fedora | linux | GPT | ext4
published: 2026-12-09
updated: 2026-12-09
pinned: false
description: 记录在 Linux（Fedora）中使用 lsblk 查看磁盘、通过 fdisk 创建 GPT 分区、使用 mkfs.ext4 格式化并配置 /etc/fstab 持久化挂载新 SATA 硬盘的完整步骤。
image: ./cover.png
tags:
  - fdisk
  - lsblk
  - ext4
  - linux
draft: false
---

# lsblk查看磁盘

```zsh
# 查看磁盘
➜ lsblk
NAME        MAJ:MIN RM   SIZE RO TYPE MOUNTPOINTS
sda           8:0    0 894.3G  0 disk
└─sda1        8:1    0 894.3G  0 part
zram0       251:0    0     8G  0 disk [SWAP]
nvme0n1     259:0    0 238.5G  0 disk
├─nvme0n1p1 259:1    0   600M  0 part /boot/efi
├─nvme0n1p2 259:2    0     2G  0 part /boot
└─nvme0n1p3 259:3    0 235.9G  0 part /home
                                  /
```

可以看到这个**sda**就是Linux识别到的临时磁盘了，它有一个默认分区**sda1**，是因为这是一个NTFS签名的Windows二手磁盘，那么接下来就需要进行重分区+格式化磁盘。

# fdisk分区

```zsh
# 确认详细信息
➜ sudo fdisk -l
...
Device     Start        End    Sectors   Size Type
/dev/sda1   2048 1875384319 1875382272 894.3G Microsoft basic data
...
# 进入交互式界面
sudo fdisk /dev/sda
# m 帮助信息
# g 新建空的 GPT 分区表
# n 创建新分区
# w 保存并退出

# 下面是实操交互式信息
Command (m for help): g
Created a new GPT disklabel (GUID: ABCDEFGH-ABCD-EFGH-DCBA-ABCDEFGHIJKLM).

Command (m for help): n
Partition number (1-128, default 1):
First sector (2048-1875384974, default 2048):
Last sector, +/-sectors or +/-size{K,M,G,T,P} (2048-1875384974, default 1875384319):

Created a new partition 1 of type 'Linux filesystem' and of size 894.3 GiB.
Partition #1 contains a ntfs signature.

Do you want to remove the signature? [Y]es/[N]o: Y

The signature will be removed by a write command.

Command (m for help): w
The partition table has been altered.
Calling ioctl() to re-read partition table.
Syncing disks.
```

```zsh
# 可以看到已经变成了Linux filesystem
➜ sudo fdisk -l /dev/sda
...
Device     Start        End    Sectors   Size Type
/dev/sda1   2048 1875384319 1875382272 894.3G Linux filesystem

# 但是还没有文件系统类型
➜ lsblk -f /dev/sda1
NAME FSTYPE FSVER LABEL UUID                                 FSAVAIL FSUSE% MOUNTPOINTS
sda1
```

下一步需要格式化**sda1**并设置文件系统为**ext4**。

# 格式化为ext4

```zsh
# 格式化，并设置卷标为 sata
sudo mkfs.ext4 -m 0 -L sata /dev/sda1
# 检查
➜ lsblk -f /dev/sda1
NAME FSTYPE FSVER LABEL UUID                                 FSAVAIL FSUSE% MOUNTPOINTS
sda1 ext4   1.0   sata  abcdefgh-abcd-efgh-dcba-abcdefghijklm
```

# 挂载分区到/data

```zsh
# 创建新目录用于挂载新分区
sudo mkdir -p /data/sata
# 查看UUID
sudo blkid -s UUID -o value /dev/sda1
# 编辑持久配置文件，避免临时挂载
sudo nano /etc/fstab
# 在最后一行新添
UUID=abcdefgh-abcd-efgh-dcba-abcdefghijklm /data/sata ext4 defaults,noatime,nofail 0 2
```

# 守护进程重载与挂载测试

```zsh
# 重载守护进程
sudo systemctl daemon-reload
# 进行挂载
sudo mount -a
# 检验是否挂载成功
df -h /data/sata
# 没问题后转移所属权
sudo chown -R $USER:$USER /data/sata
```
